/**
 * The newest chats while the first /sync of an account still runs.
 *
 * The server needs minutes to put the first /sync of a very large account
 * together. The newest chats alone it knows at once: sliding sync (MSC4186,
 * Synapse 1.114 and later) returns them in a fraction of a second. On the first
 * load of an account both run side by side. The SDK gets the newest chats, and
 * then what happens in any chat, in the form of small /sync answers.
 *
 * The normal /sync has the last word. Its first answer completes the account,
 * without what these chats already have (merge()). Sliding sync goes on until the
 * second answer has brought what happened meanwhile, so there is no moment in
 * which a message waits or a call does not ring. Of a chat that /sync has brought
 * itself, only later messages are taken from here.
 *
 * Nothing of this is saved: the sync token, the SDK's saved copy of the account
 * and all that follows stay those of the normal /sync. When the server cannot do
 * it or a request fails, the first load is what it was before.
 */
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/browser-index.js";
import type { ISyncResponse } from "matrix-js-sdk-bastyon/lib/sync-accumulator";
import { letOthersWork } from "@/shared/lib/yield-to-main";
import { Chat, OPEN_GROUP_MEMBERS, tsOf, type RawEvent, type SlidingRoom, type SyncRoom } from "./quick-start-chat";
import { ROOMS_PER_SLICE, type BetweenSyncs } from "./sync-slices";

/** An account whose first /sync is here by then does not need it. */
export const START_AFTER_MS = 3_000;
/** Three screens of the chat list. */
const CHATS = 30;
/** As the filter of the normal /sync. */
const TIMELINE_LIMIT = 4;
/** So many messages are fetched when more have come than an answer holds. */
const GAP_LIMIT = 50;
/** A call that began earlier does not ring any more. */
const CALL_MS = 60_000;
const POLL_MS = 15_000;
/** The answer itself, on top of the poll time. Messages and calls wait for it: what
 *  takes longer comes with the account. */
const ANSWER_MS = 30_000;
/** After a failed request, twice as long after the second and so on. */
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 30_000;
/** Encrypted groups come with all members and keys. That is much data: they come
 *  last, a few at a time. */
const GROUPS_AT_ONCE = 2;
const KINDS = ["join", "invite", "leave", "knock"] as const;

interface SlidingAnswer {
  pos: string;
  lists?: Record<string, { ops?: Array<{ room_ids?: string[] }> }>;
  rooms?: Record<string, SlidingRoom>;
  extensions?: {
    receipts?: { rooms?: Record<string, RawEvent> };
    account_data?: { rooms?: Record<string, RawEvent[]> };
  };
}
type SyncRooms = Partial<Record<(typeof KINDS)[number], Record<string, SyncRoom>>>;

interface SdkRoom {
  currentState: {
    getStateEvents(type: string, stateKey: string): { getTs(): number } | null;
    setJoinedMemberCount(count: number | null): void;
  };
  getJoinedMembers(): unknown[];
  getLiveTimeline(): { getEvents(): Array<{ getId(): string; getTs(): number }> };
  getUnreadNotificationCount(): number;
}
/** The parts of the client used here. */
interface ClientParts {
  http: {
    authedRequest(
      method: string, path: string, query: Record<string, string>, body: unknown,
      opts: { prefix?: string; localTimeoutMs: number; abortSignal: AbortSignal },
    ): Promise<unknown>;
  };
  /** Collects the events of calls, and looks at them after each /sync. */
  callEventHandler?: { onSync(): void };
  pushRules?: unknown;
  getUserId(): string | null;
  getRoom(roomId: string): SdkRoom | null;
  getRoomPushRule(scope: "global", roomId: string): { actions?: unknown[] } | undefined;
}

export interface QuickStart {
  /** The SDK has this chat from here and gets what happens in it. */
  has(roomId: string): boolean;
  /** What the SDK gets of this part of a /sync answer. */
  merge(part: ISyncResponse): ISyncResponse;
  /** The SDK has worked through an answer of /sync. True when that was the last
   *  one that needed merge(). */
  synced(): boolean;
  /** Back in the app or on another network: what is under way may never end. */
  retryNow(): void;
  /** The client is not used any more. */
  stop(): void;
}

/**
 * @param between - gives the SDK something between two parts of a /sync answer.
 * @param stateTypes - the state the normal /sync brings of every chat.
 * @param onChats - the SDK has these chats now.
 */
export function startQuickStart(
  client: MatrixClient, between: BetweenSyncs, stateTypes: readonly string[], onChats: (roomIds: string[]) => void,
): QuickStart {
  const parts = client as unknown as ClientParts;
  const me = parts.getUserId() ?? "";
  const startedAt = Date.now();
  const chats = new Map<string, Chat>();
  /** Chats whose messages /sync has brought itself. */
  const inSync = new Set<string>();
  /** The SDK is working through the first answer, or done with it. */
  let isMerging = false;
  /** Answers of /sync that the SDK has worked through. */
  let syncs = 0;
  let isStopped = false;
  /** Ends the request or the pause under way. */
  let waiting = new AbortController();

  const chatOf = (id: string): Chat => {
    let chat = chats.get(id);
    if (!chat) {
      const isMuted = () => !!parts.pushRules && !!parts.getRoomPushRule("global", id)?.actions?.includes("dont_notify");
      chats.set(id, (chat = new Chat(me, isMuted)));
    }
    return chat;
  };

  const pause = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    waiting.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

  const request = async (pos: string | undefined, pollMs: number): Promise<SlidingAnswer> => {
    const subscriptions: Record<string, unknown> = {};
    for (const [id, chat] of chats) {
      if (!chat.isSubscribed) continue;
      // Of a large group only the members who wrote the messages, and me.
      if (chat.isLarge) chat.isPartial = true;
      subscriptions[id] = {
        timeline_limit: TIMELINE_LIMIT,
        required_state: stateTypes.flatMap((type) =>
          type === "m.room.member" && chat.isLarge ? [[type, "$LAZY"], [type, "$ME"]] : [[type, "*"]]),
      };
    }
    return await parts.http.authedRequest(
      "POST", "/org.matrix.simplified_msc3575/sync", { timeout: String(pollMs), ...(pos ? { pos } : {}) },
      {
        conn_id: "quick-start",
        // Only which chats these are. What they contain is asked for one by one.
        // My own membership here: together with "$LAZY" Synapse leaves it out when
        // a chat is asked for that it has already named.
        lists: {
          newest: {
            ranges: [[0, CHATS - 1]], filters: { is_invite: false },
            timeline_limit: 0, required_state: [["m.room.member", "$ME"]],
          },
        },
        room_subscriptions: subscriptions,
        extensions: {
          receipts: { enabled: true, lists: [], rooms: ["*"] },
          account_data: { enabled: true, lists: [], rooms: ["*"] },
        },
      },
      { prefix: "/_matrix/client/unstable", localTimeoutMs: pollMs + ANSWER_MS, abortSignal: waiting.signal },
    ) as SlidingAnswer;
  };

  /** More may have come in a chat than the answer holds, and a call among it has
   *  to ring: the rest is fetched. What is beyond that is a gap, as after any /sync. */
  const fillGap = async (id: string, room: SlidingRoom): Promise<void> => {
    const { timeline = [], limited, prev_batch } = room;
    const isKnown = chats.get(id)?.isKnown ?? false;
    const isOfCall = ({ type, unsigned }: RawEvent) => type.startsWith("m.call.") && (unsigned?.age ?? 0) < CALL_MS;
    const isCut = isKnown
      ? !timeline.some(({ event_id }) => chatOf(id).hasEvent(event_id))
      : timeline.length > 0 && isOfCall(timeline[0]) && timeline[0].type !== "m.call.invite";
    if (!limited || !prev_batch || !isCut) return;
    const { signal } = waiting;
    try {
      const { chunk } = await parts.http.authedRequest(
        "GET", `/rooms/${encodeURIComponent(id)}/messages`, { from: prev_batch, dir: "b", limit: String(GAP_LIMIT) },
        undefined, { localTimeoutMs: ANSWER_MS, abortSignal: signal },
      ) as { chunk: RawEvent[] };
      // The newest first.
      const end = chunk.findIndex((event) => (isKnown ? chatOf(id).hasEvent(event.event_id) : !isOfCall(event)));
      if (end < 0) return;
      room.timeline = [...chunk.slice(0, end).reverse(), ...timeline];
      room.limited = !isKnown;
    } catch (e) {
      if (!signal.aborted) console.warn(`[sync] newest chats: a gap stays in ${id}:`, e);
    }
  };

  /** Subscribes to the chats that come next; false when all are. */
  const subscribeNext = (named: Record<string, SlidingRoom>): boolean => {
    const next = [...chats].filter(([id, chat]) => !chat.isSubscribed && chat.isJoined && !chat.isTooSlow
      // The answer the SDK is working through has the others.
      && (!isMerging || id in named)).map(([, chat]) => chat);
    const light = next.filter((chat) => !chat.isEncryptedGroup);
    for (const chat of light.length > 0 ? light : next.slice(0, GROUPS_AT_ONCE)) chat.isSubscribed = true;
    return next.length > 0;
  };

  /** Too much for this line: without the chats asked for last the answer is small. */
  const leaveOutNew = () => {
    for (const chat of chats.values()) {
      if (chat.isKnown || !chat.isSubscribed) continue;
      chat.isSubscribed = false;
      chat.isTooSlow = true;
    }
  };

  /** The state of an answer is that before its first message. When the SDK knows
   *  the messages already it would go back to it. */
  const withoutOldState = (id: string, events: RawEvent[]): RawEvent[] => {
    const state = parts.getRoom(id)?.currentState;
    return events.filter((event) => {
      const has = state?.getStateEvents(event.type, event.state_key!);
      return !has || has.getTs() < tsOf(event);
    });
  };

  /** Of a chat that /sync has brought itself: what is later than the last message
   *  of the SDK, or null. Of anything before it, the SDK knows that it is missing. */
  const laterOf = (id: string, room: SlidingRoom): SlidingRoom | null => {
    const { timeline = [], limited } = room;
    // Without the messages that are still being sent.
    const events = parts.getRoom(id)?.getLiveTimeline().getEvents().filter((event) => event.getId().startsWith("$")) ?? [];
    const last = events[events.length - 1];
    const later = last ? timeline.filter((event) => tsOf(event) > last.getTs()) : timeline;
    if (later.length === 0) return null;
    const follows = !!last && (timeline.some(({ event_id }) => event_id === last.getId())
      || (!limited && chatOf(id).hasEvent(last.getId())));
    return { ...room, required_state: withoutOldState(id, room.required_state ?? []), timeline: later, limited: !follows };
  };

  /** The form of a normal /sync. */
  const toSync = (ids: string[], { rooms = {}, extensions = {} }: SlidingAnswer): SyncRooms => {
    const join: Record<string, SyncRoom> = {};
    const leave: Record<string, SyncRoom> = {};
    for (const id of ids) {
      const chat = chatOf(id);
      const isInSync = inSync.has(id);
      const receipts = extensions.receipts?.rooms?.[id];
      const all = { ...rooms[id], required_state: [...chat.stateOfList.splice(0), ...(rooms[id]?.required_state ?? [])] };
      const room = isInSync ? laterOf(id, all) : all;
      chat.add(all.timeline ?? [], receipts);
      // That I have left it, /sync says itself.
      if (!room || (isInSync && !chat.isJoined)) continue;
      const { required_state: state = [], timeline = [], limited = false, prev_batch } = room;
      const unread = isInSync ? chat.unread(parts.getRoom(id)?.getUnreadNotificationCount(), timeline) : chat.unread();
      (chat.isJoined ? join : leave)[id] = {
        state: { events: state },
        timeline: { events: timeline, limited, prev_batch },
        ephemeral: { events: receipts ? [receipts] : [] },
        account_data: { events: extensions.account_data?.rooms?.[id] ?? [] },
        // The SDK counts the members itself, but a large group has only some. One
        // that is no longer large gets its others first: until then it must not
        // be taken for a group that can be encrypted.
        summary: chat.hasAllMembers ? {} : { "m.joined_member_count": Math.max(chat.members, OPEN_GROUP_MEMBERS) },
        unread_notifications: { notification_count: unread, highlight_count: 0 },
      };
    }
    return { join, leave };
  };

  /** The server's number would stay as it is: with all members here the SDK counts. */
  const countMembers = (id: string) => {
    const chat = chatOf(id);
    const room = parts.getRoom(id);
    if (room && room.getJoinedMembers().length >= chat.members) chat.isPartial = false;
    if (chat.hasAllMembers) room?.currentState.setJoinedMemberCount(null);
  };

  /** Gives the SDK what the answer has of the chats that were asked for. */
  const feed = async (answer: SlidingAnswer): Promise<void> => {
    const { rooms, extensions } = answer;
    const named = { ...rooms, ...extensions?.receipts?.rooms, ...extensions?.account_data?.rooms };
    const ids = [...chats].filter(([id, chat]) => id in named && chat.isSubscribed && (chat.isJoined || chat.isKnown))
      .map(([id]) => id);
    const added: string[] = [];
    for (let i = 0; i < ids.length && !isStopped; i += ROOMS_PER_SLICE) {
      const part = ids.slice(i, i + ROOMS_PER_SLICE);
      await between(async (process) => {
        if (isStopped) return;
        await process({}, { rooms: toSync(part, answer) } as unknown as ISyncResponse);
        for (const id of part) {
          const chat = chatOf(id);
          countMembers(id);
          if (!chat.isKnown) added.push(id);
          chat.isKnown = true;
        }
      });
      // The SDK does this only after a /sync of its own.
      parts.callEventHandler?.onSync();
      await letOthersWork();
    }
    if (added.length === 0 || isStopped) return;
    console.info(`[sync] newest chats: ${added.length} came after ${Date.now() - startedAt} ms`);
    onChats(added);
  };

  const run = async (): Promise<void> => {
    await pause(START_AFTER_MS);
    if (isMerging) return;
    let pos: string | undefined;
    /** Of this connection. */
    let answers = 0;
    let failures = 0;
    let more = true;
    while (!isStopped) {
      const { signal } = (waiting = new AbortController());
      const askedAt = Date.now();
      let answer: SlidingAnswer;
      try {
        answer = await request(pos, more ? 0 : POLL_MS);
        await Promise.all(Object.entries(answer.rooms ?? {}).map(([id, room]) => fillGap(id, room)));
        answers++;
        failures = 0;
      } catch (e) {
        const { errcode, httpStatus = 0 } = e as { errcode?: string; httpStatus?: number };
        if (errcode === "M_UNKNOWN_POS") {
          // A restarted server forgets the connection: the next one begins at once.
          const isForgotten = answers > 1;
          pos = undefined;
          answers = 0;
          if (isForgotten) continue;
        } else if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429) {
          // One that does not have sliding sync says so.
          throw e;
        }
        if (!signal.aborted && more && Date.now() - askedAt >= ANSWER_MS) leaveOutNew();
        if (!signal.aborted) await pause(Math.min(++failures * RETRY_MS, MAX_RETRY_MS));
        if (signal.aborted) failures = 0;
        continue;
      }
      // Given up while a gap was being filled: the same is asked for again.
      if (signal.aborted) continue;
      // The account was faster than the list of its newest chats.
      if (isMerging && chats.size === 0) return;
      pos = answer.pos;
      const { lists = {}, rooms = {} } = answer;
      // In the order of the list, the newest first.
      for (const { ops = [] } of Object.values(lists)) for (const { room_ids = [] } of ops) room_ids.forEach(chatOf);
      for (const [id, room] of Object.entries(rooms)) chatOf(id).note(room);
      await feed(answer);
      more = subscribeNext(rooms);
    }
  };

  run().catch((e) => {
    if (!isStopped) console.warn(`[sync] newest chats: ended with ${chats.size} chats:`, e);
  });

  const retryNow = () => waiting.abort();
  // As the SDK does for its own requests.
  window.addEventListener("online", retryNow);
  const stop = () => {
    isStopped = true;
    window.removeEventListener("online", retryNow);
    waiting.abort();
  };

  return {
    has: (id) => chats.get(id)?.isKnown ?? false,
    merge(part) {
      isMerging = true;
      const rooms: SyncRooms = {};
      for (const kind of KINDS) {
        const of = (rooms[kind] = { ...(part.rooms as unknown as SyncRooms | undefined)?.[kind] });
        for (const [id, room] of Object.entries(of)) {
          const chat = chats.get(id);
          const { events } = room.timeline ?? room.invite_state ?? room.knock_state ?? { events: [] };
          if (chat && kind === "join") chat.isInSync = true;
          if (!chat?.isKnown) {
            inSync.add(id);
          } else if (syncs > 0 || !chat.isAheadOf(events)) {
            inSync.add(id);
            if (room.state) of[id] = { ...room, state: { events: withoutOldState(id, room.state.events) } };
          } else if (kind !== "join" || !parts.getRoom(id)) {
            // Deleted since. Or I was not in it then, and now I am.
            delete of[id];
          } else {
            const counts = room.unread_notifications;
            of[id] = {
              ...room,
              // Members of a large group, whether they came long ago or just now.
              state: { events: withoutOldState(id, [...room.state.events, ...events.filter((event) => event.state_key !== undefined)]) },
              timeline: { events: [] },
              unread_notifications: {
                ...counts, notification_count: chat.unreadSince(counts?.notification_count ?? 0, events[events.length - 1]),
              },
            };
          }
        }
      }
      return { ...part, rooms } as unknown as ISyncResponse;
    },
    synced() {
      for (const id of chats.keys()) countMembers(id);
      // The second answer has what happened while the SDK worked through the first.
      if (++syncs === 2) stop();
      // What came last from here can be in the third one again.
      return syncs > 2;
    },
    retryNow,
    stop,
  };
}
