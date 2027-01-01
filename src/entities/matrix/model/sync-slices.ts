/**
 * Keeps the app usable while the SDK works through a large /sync answer.
 *
 * The SDK handles all chats of an answer in one run of promises, which never
 * gives the main thread back. Its saved copy of the account is read that way at
 * every start: with 5,000 chats 1.5 s on a desktop and about 5 s on a phone in
 * which no tap is handled and no frame drawn. The first load of an account and
 * the catch-up after hours offline have the same gap.
 *
 * Here the SDK gets a large answer as many small ones, the newest chats first,
 * and everything else has its turn in between. A chat is still handled in one
 * piece, so nobody sees one half done.
 */
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/browser-index.js";
import type { ISyncResponse } from "matrix-js-sdk-bastyon/lib/sync-accumulator";
import type { ISyncStateData } from "matrix-js-sdk-bastyon/lib/sync";
import { afterOpenChat } from "@/shared/lib/open-chat-first";
import { letOthersWork } from "@/shared/lib/yield-to-main";

export const ROOMS_PER_SLICE = 5;
/** Others wait this long at most, plus one slice: less than a frame. */
const TURN_MS = 8;

const KINDS = ["join", "invite", "leave", "knock"] as const;
type Kind = (typeof KINDS)[number];
type RoomData = { timeline?: Events; invite_state?: Events; knock_state?: Events };
type Events = { events?: Array<{ origin_server_ts?: number }> };
type RoomMaps = Partial<Record<Kind, Record<string, RoomData>>>;

/** The part of the SDK's private SyncApi that is used here. */
interface SyncApi {
  processSyncResponse(state: ISyncStateData, data: ISyncResponse): Promise<void>;
  catchingUp?: boolean;
}

/** Gives the SDK chats that do not come with /sync, when it is done with the part
 *  of an answer it is working on. `work` gets the SDK's own function for it. */
export type BetweenSyncs = (work: (process: SyncApi["processSyncResponse"]) => Promise<void>) => Promise<void>;

function newestTs(room: RoomData): number {
  const events = (room.timeline ?? room.invite_state ?? room.knock_state)?.events;
  return events?.[events.length - 1]?.origin_server_ts ?? 0;
}

/** The same answer in several parts: what belongs to the account goes with the
 *  first, the encryption key counts (handled after the chats) with the last. */
export function sliceSyncResponse(data: ISyncResponse): ISyncResponse[] {
  const maps = (data.rooms ?? {}) as unknown as RoomMaps;
  const rooms = KINDS.flatMap((kind) =>
    Object.entries(maps[kind] ?? {}).map(([id, room]) => ({ kind, id, room, ts: newestTs(room) })));
  if (rooms.length <= ROOMS_PER_SLICE) return [data];
  rooms.sort((a, b) => b.ts - a.ts);

  const { rooms: _rooms, account_data, presence, to_device, ...last } = data;
  const slices: Partial<ISyncResponse>[] = [];
  for (let i = 0; i < rooms.length; i += ROOMS_PER_SLICE) {
    const part: RoomMaps = {};
    for (const { kind, id, room } of rooms.slice(i, i + ROOMS_PER_SLICE)) (part[kind] ??= {})[id] = room;
    slices.push({ next_batch: data.next_batch, rooms: part as unknown as ISyncResponse["rooms"] });
  }
  Object.assign(slices[0], { account_data, presence, to_device });
  Object.assign(slices[slices.length - 1], last);
  return slices as ISyncResponse[];
}

/**
 * Call before startClient(), which creates the SyncApi and starts it at once.
 *
 * @param onWholeAccount - true while an answer with the whole account (the saved
 *   copy or a first /sync) is being worked through: the SDK's list of chats is
 *   not complete then.
 * @param beforePart - what the SDK gets of each part, decided when it is the next
 *   one.
 */
export function sliceLargeSyncs(
  client: MatrixClient,
  onWholeAccount: (loading: boolean) => void,
  beforePart: (part: ISyncResponse) => ISyncResponse = (part) => part,
): BetweenSyncs {
  let current: SyncApi | undefined;
  let process: SyncApi["processSyncResponse"] | undefined;
  let last: Promise<unknown> = Promise.resolve();
  /** One after another: two at a time could mix up the messages of a chat. */
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const turn = last.then(work);
    last = turn.catch(() => { /* the caller has it */ });
    return turn;
  };

  const slice = (api: SyncApi) => {
    const whole = api.processSyncResponse.bind(api);
    process = whole;
    api.processSyncResponse = async (state, data) => {
      const give = (part: ISyncResponse) => inTurn(() => whole(state, beforePart(part)));
      const slices = sliceSyncResponse(data);
      if (slices.length === 1) return give(data);
      if (!state.oldSyncToken) onWholeAccount(true);
      try {
        let turn = performance.now();
        let catchingUp = api.catchingUp;
        for (const [i, part] of slices.entries()) {
          if (performance.now() - turn > TURN_MS) {
            await letOthersWork();
            // Not with what comes after hours offline: that may be the news of
            // the opened chat itself.
            if (!state.oldSyncToken) await afterOpenChat();
            // Signed out or replaced meanwhile. The SDK saves the whole answer
            // itself, so the next client misses nothing.
            if (current !== api) return;
            turn = performance.now();
          }
          await give(part);
          // Only the first part has the to-device messages this depends on.
          if (i === 0) catchingUp = api.catchingUp;
        }
        api.catchingUp = catchingUp;
      } finally {
        if (!state.oldSyncToken) onWholeAccount(false);
      }
    };
  };

  Object.defineProperty(client, "syncApi", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (api: SyncApi | undefined) => {
      current = api;
      if (typeof api?.processSyncResponse === "function") slice(api);
    },
  });
  return (work) => inTurn(async () => {
    const api = current;
    if (!api || !process) return;
    const { catchingUp } = api;
    await work(process);
    // Says what the last answer of /sync had.
    api.catchingUp = catchingUp;
  });
}
