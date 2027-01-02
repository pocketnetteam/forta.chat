// @vitest-environment happy-dom
/**
 * A message sent from here, from the outbox to the check marks in the chat and in
 * the chat list: the real SDK, MatrixClientService, chat store, SyncEngine and
 * Dexie against a simulated home server, on a virtual clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import {
  advance, freshPhone, muteConsole, settle, startApp, useVirtualClock, type App,
} from "@/entities/matrix/model/__tests__/first-sync-harness";
import { useAuthStore } from "@/entities/auth/model/stores";
import { MatrixKit } from "@/entities/matrix/model/matrix-kit";
import { deleteChatDb, initChatDb, type ChatDbKit } from "@/shared/lib/local-db";
import { hexEncode } from "@/shared/lib/matrix/functions";

type Raw = Record<string, unknown>;
const HS = "matrix.pocketnet.app";
const MY_ADDRESS = "PMyAddress";
const ME = `@${hexEncode(MY_ADDRESS)}:${HS}`;
const PEER = `@${hexEncode("PPeerAddress")}:${HS}`;
const ROOM = `!group:${HS}`;
const OTHER_ROOM = `!other:${HS}`;
const MINUTE = 60_000;

let app: App;
vi.mock("@/entities/matrix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/entities/matrix")>()),
  getMatrixClientService: () => app.service,
}));
import { useChatStore } from "../chat-store";

/** In a buffer of its own: a short text would come in Node's shared one, which the first /sync is not made for. */
const json = (body: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream({ start: (body) => { body.enqueue(bytes); body.close(); } });
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
};

/** Answers /sync with what is new, and takes messages. */
class HomeServer {
  /** How far the phone's clock is ahead. */
  phoneIsAhead = 0;
  /** Synapse names the transaction only to the session that sent the event. */
  namesTransaction = true;
  /** Runs between storing a message and the answer to the phone. */
  beforeAnswer: () => Promise<unknown> = async () => undefined;
  /** Runs before a message is stored. */
  beforeStoring: () => Promise<unknown> = async () => undefined;
  readonly received: Raw[] = [];
  private news: Record<string, { timeline: Raw[]; ephemeral: Raw[] }> = {};
  private poll: (() => void) | null = null;
  private batch = 1;
  private count = 0;

  now(): number { return Date.now() - this.phoneIsAhead; }
  nowS(): number { return 0; }
  probe(): Promise<{ status: number; data: object }> { return Promise.resolve({ status: 200, data: {} }); }

  /** An event the phone gets with the next answer. */
  say(roomId: string, sender: string, body: string): Raw {
    return this.add(roomId, { type: "m.room.message", sender, content: { msgtype: "m.text", body } });
  }

  add(roomId: string, event: Raw): Raw {
    const stored = { event_id: `$${++this.count}`, origin_server_ts: this.now(), unsigned: {}, ...event };
    this.newsOf(roomId).timeline.push(stored);
    this.answerPoll();
    return stored;
  }

  read(roomId: string, user: string, eventId: string): void {
    this.newsOf(roomId).ephemeral.push({ type: "m.receipt", content: { [eventId]: { "m.read": { [user]: { ts: this.now() } } } } });
    this.answerPoll();
  }

  /** A request that is repeated gets the answer to the first one. */
  private once(transaction: string, store: () => Raw): Raw {
    const known = this.stored.get(transaction);
    if (known) return known;
    const event = store();
    this.stored.set(transaction, event);
    if (event.type !== "m.room.redaction") this.received.push(event);
    return event;
  }
  private readonly stored = new Map<string, Raw>();

  /** The phone hears nothing from /sync until this ends. */
  holdSync(): () => void {
    this.isHeld = true;
    return () => { this.isHeld = false; this.answerPoll(); };
  }
  private isHeld = false;

  readonly fetch: typeof fetch = async (resource, init) => {
    const url = new URL(String(resource));
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith("/sync")) return this.sync(url.searchParams.get("since"), Number(url.searchParams.get("timeout")), init?.signal);
    const send = /\/rooms\/([^/]+)\/send\/([^/]+)\/(.+)$/.exec(path);
    if (send) {
      await this.beforeStoring();
      const [, roomId, type, transaction] = send;
      const event = this.once(transaction, () => this.add(roomId, {
        type, sender: ME, content: JSON.parse(String(init?.body)),
        unsigned: this.namesTransaction ? { transaction_id: transaction } : {},
      }));
      await this.beforeAnswer();
      return json({ event_id: event.event_id });
    }
    const redact = /\/rooms\/([^/]+)\/redact\/([^/]+)\/(.+)$/.exec(path);
    if (redact) {
      const [, roomId, redacts, transaction] = redact;
      const event = this.once(transaction, () => this.add(roomId, { type: "m.room.redaction", sender: ME, redacts, content: { redacts } }));
      return json({ event_id: event.event_id });
    }
    if (path.endsWith("/login")) return json({ user_id: ME, access_token: "t", device_id: "D" });
    if (path.endsWith("/filter")) return json({ filter_id: "f1" });
    if (path.endsWith("/versions")) return json({ versions: ["v1.1", "r0.6.1"] });
    if (path.includes("/pushrules")) return json({ global: {} });
    if (path.endsWith("/messages")) return json({ chunk: [], start: "p" });
    return json({});
  };

  private newsOf(roomId: string) { return this.news[roomId] ??= { timeline: [], ephemeral: [] }; }
  private answerPoll(): void { if (!this.isHeld) this.poll?.(); }

  private async sync(since: string | null, timeout: number, signal?: AbortSignal | null): Promise<Response> {
    if (since && (this.isHeld || Object.keys(this.news).length === 0)) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, timeout || 0);
        this.poll = () => { clearTimeout(timer); this.poll = null; resolve(); };
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    const news = this.isHeld ? {} : this.news;
    if (!this.isHeld) this.news = {};
    const join = Object.fromEntries(Object.entries(news).map(([roomId, { timeline, ephemeral }]) => [roomId, {
      state: { events: since ? [] : this.stateOf(roomId) },
      timeline: { events: timeline, limited: !since, prev_batch: "p" },
      ephemeral: { events: ephemeral }, account_data: { events: [] }, unread_notifications: {},
    }]));
    return json({ next_batch: `s${++this.batch}`, rooms: { join } });
  }

  private stateOf(roomId: string): Raw[] {
    const state = (type: string, key: string, sender: string, content: Raw) =>
      ({ type, state_key: key, sender, event_id: `$${type}${key}${roomId}`, origin_server_ts: 1, content });
    return [
      state("m.room.create", "", PEER, { creator: PEER }),
      state("m.room.join_rules", "", PEER, { join_rule: "public" }),
      state("m.room.name", "", PEER, { name: roomId === ROOM ? "Group" : "Other" }),
      ...[ME, PEER, `@${hexEncode("PThird")}:${HS}`].map((user) => state("m.room.member", user, user, { membership: "join" })),
    ];
  }
}

describe("a message to a group, in the chat and in the chat list", () => {
  let server: HomeServer;
  let store: ReturnType<typeof useChatStore>;
  let kit: ChatDbKit;

  /** Signs in, as stores.ts does. */
  const open = async (options: Partial<Pick<HomeServer, "phoneIsAhead" | "namesTransaction">> = {}) => {
    server = Object.assign(new HomeServer(), options);
    server.say(OTHER_ROOM, PEER, "elsewhere");
    await advance(MINUTE, MINUTE);
    server.say(ROOM, PEER, "earlier");
    await advance(10 * MINUTE, MINUTE);
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
    (useAuthStore() as { address: string | null }).address = MY_ADDRESS;
    app = await startApp(server as never, {
      onSync: (state) => { if (state === "PREPARED" || state === "SYNCING") store.refreshRooms(state); },
      onTimeline: (event, room) => {
        const roomId = typeof room === "string" ? room : (room as { roomId: string }).roomId;
        store.markRoomChanged(roomId);
        if (store.roomsInitialized) void store.handleTimelineEvent(event, roomId);
      },
      onOwnEcho: (event, roomId) => { void store.handleOwnEcho(event, roomId); },
      onReceipt: (event, room) => store.handleReceiptEvent(event, room),
    });
    kit = initChatDb(MY_ADDRESS, async () => undefined, undefined, undefined, undefined, () => app.service.getUserId());
    store.setHelpers(new MatrixKit(app.service), { rooms: {} } as never);
    store.setChatDbKit(kit);
    store.refreshRooms("PREPARED");
    await advance(3000, 200);
    expect(store.sortedRooms.map((room) => room.lastMessage?.content)).toEqual(["earlier", "elsewhere"]);
    store.setActiveRoom(ROOM);
    await advance(3000, 500);
  };

  const send = async (content: string) => {
    const local = await kit.messages.createLocal({ roomId: ROOM, senderId: MY_ADDRESS, content });
    await kit.syncEngine.enqueue("send_message", ROOM, { content }, local.clientId, 5);
    return local;
  };
  /** The check marks are only for messages of one's own. */
  const mark = (message: { content: string; status: string; senderId: string } | undefined) =>
    message && (message.senderId === MY_ADDRESS ? `${message.content} (${message.status})` : message.content);
  const shown = () => ({
    chat: store.activeMessages.filter((message) => message.senderId === MY_ADDRESS).map(mark),
    list: mark(store.sortedRooms.find((room) => room.id === ROOM)?.lastMessage),
    top: store.sortedRooms[0]?.name,
  });
  const expectShown = (text: string) => expect(shown()).toEqual({ chat: [text], list: text, top: "Group" });
  const listDate = async () => (await kit.rooms.getRoom(ROOM))!.lastMessageTimestamp;
  /** Something happens in another chat: /sync answers, and the list is refreshed. */
  const refresh = async () => {
    server.read(OTHER_ROOM, PEER, "$1");
    await advance(1000, 100);
  };
  /** Every few minutes all rooms are compared with the SDK's. */
  const refreshAll = async () => {
    store.refreshRoomsNow();
    await advance(1000, 100);
  };

  beforeEach(() => {
    freshPhone();
    useVirtualClock();
    muteConsole();
  });
  afterEach(async () => {
    store.cleanup();
    await deleteChatDb();
    app.service.destroy();
    await settle();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe.each([["names", true], ["does not name", false]])("the server %s the transaction", (_name, namesTransaction) => {
    describe.each([["right", 0], ["5 minutes ahead", 5 * MINUTE], ["5 minutes behind", -5 * MINUTE]])("the clock is %s", (_clock, phoneIsAhead) => {
      beforeEach(() => open({ namesTransaction, phoneIsAhead }));

      it("the list is refreshed before the answer", async () => {
        const answer = Promise.withResolvers<void>();
        server.beforeStoring = () => answer.promise;
        const local = await send("hello");
        await advance(500, 100);
        expectShown("hello (sending)");
        await refresh();
        expectShown("hello (sending)");
        expect(await listDate()).toBe(local.timestamp);
        answer.resolve();
        await advance(1000, 100);
        expectShown("hello (sent)");
        expect(await listDate()).toBe(server.received[0].origin_server_ts);
        await refresh();
        expectShown("hello (sent)");
      });

      it("the answer comes long before the message itself", async () => {
        server.say(ROOM, PEER, "hi"); // by a clock that is behind, this is still to come
        await advance(1000, 100);
        const release = server.holdSync();
        const local = await send("hello");
        await advance(1000, 100);
        await refreshAll();
        expectShown("hello (sent)");
        expect(await listDate()).toBe(local.timestamp);
        release();
        for (const next of [refresh, refreshAll]) {
          await next();
          expectShown("hello (sent)");
          expect(await listDate()).toBe(server.received[0].origin_server_ts);
        }
      });

      it("the message itself comes before the answer", async () => {
        const answer = Promise.withResolvers<void>();
        server.beforeAnswer = () => answer.promise;
        await send("hello");
        await refresh();
        expectShown("hello (sent)");
        answer.resolve();
        await advance(1000, 100);
        expectShown("hello (sent)");
        expect(await listDate()).toBe(server.received[0].origin_server_ts);
      });

      it("the answer gets lost", async () => {
        server.beforeAnswer = async () => { throw new TypeError("Failed to fetch"); };
        await send("hello");
        await refresh();
        expectShown("hello (sent)");
        await advance(2 * MINUTE, 10_000);
        expectShown("hello (sent)");
        expect(server.received).toHaveLength(1);
      });

      it("an answer comes together with the message itself", async () => {
        const release = server.holdSync();
        await send("hello");
        await advance(1000, 100);
        const answer = server.say(ROOM, PEER, "hi");
        release();
        await advance(1000, 100);
        expect(shown()).toMatchObject({ chat: [expect.stringMatching(/^hello \((sent|read)\)$/)], list: "hi" });
        expect(await listDate()).toBe(answer.origin_server_ts);
      });

      it.each(["the outbox is faster", "/sync is faster", "both at once"])(
        "what others write while it waits for the network comes after it: %s", async (what) => {
          const release = server.holdSync();
          server.beforeStoring = async () => { throw new TypeError("Failed to fetch"); };
          await send("mine");
          await advance(5000, 500);
          server.say(ROOM, PEER, "theirs 1");
          await advance(5000, 500);
          server.say(ROOM, PEER, "theirs 2");
          await advance(3000, 500);
          expectShown("mine (sending)");

          if (what !== "the outbox is faster") release();
          if (what === "/sync is faster") await advance(3000, 500);
          server.beforeStoring = async () => undefined;
          await advance(MINUTE, 500);
          release();
          await refresh();
          // By a clock that is ahead, mine was written after theirs: so the server's order decides.
          expect(shown()).toMatchObject({ list: phoneIsAhead > 0 ? "mine (sent)" : "theirs 2", top: "Group" });
          expect(store.activeMessages.at(-1)?.content).toBe(phoneIsAhead > 0 ? "mine" : "theirs 2");
        });

      it("the other side reads it, and answers", async () => {
        const local = await send("hello");
        await refresh();
        server.read(ROOM, PEER, server.received[0].event_id as string);
        await advance(1000, 100);
        expectShown("hello (read)");
        expect((await kit.messages.getByClientId(local.clientId))?.timestamp).toBe(local.timestamp);

        const answer = server.say(ROOM, PEER, "hi");
        await advance(1000, 100);
        expect(shown()).toEqual({ chat: ["hello (read)"], list: "hi", top: "Group" });
        expect(await listDate()).toBe(answer.origin_server_ts);
      });
    });
  });

  it("a message that is edited and then deleted", async () => {
    await open();
    await send("at five");
    await refresh();
    const eventId = server.received[0].event_id as string;
    await kit.db.transaction("rw", [kit.db.messages, kit.db.rooms, kit.db.pendingOps], async () => {
      await kit.messages.editLocal(eventId, "at six");
      await kit.syncEngine.enqueue("edit_message", ROOM, { eventId, newContent: "at six" });
    });
    await advance(500, 100);
    expectShown("at six (sent)");
    await refresh();
    expect(server.received).toHaveLength(2);
    expectShown("at six (sent)");
    expect(await listDate()).toBe(server.received[0].origin_server_ts);

    await kit.eventWriter.writeRedaction({ redactedEventId: eventId, roomId: ROOM });
    await kit.syncEngine.enqueue("delete_message", ROOM, { eventId });
    await refresh();
    expect(shown()).toEqual({ chat: [" (sent)"], list: "🚫 Message deleted (sent)", top: "Group" });
    expect(await listDate()).toBe(server.received[0].origin_server_ts);
  });

  it("a chat whose history is loaded meanwhile has the message once", async () => {
    await open();
    const answer = Promise.withResolvers<void>();
    server.beforeStoring = () => answer.promise;
    await send("hello");
    await refresh();
    const loaded = store.loadRoomMessages(ROOM);
    await advance(1000, 100);
    await loaded;
    expectShown("hello (sending)");
    answer.resolve();
    await advance(1000, 100);
    expectShown("hello (sent)");
  });

  it("an entry that an older build left with a clock gets its check mark after the next start", async () => {
    await open();
    await send("hello");
    await refresh();
    await kit.rooms.updateRoom(ROOM, {
      lastMessageLocalStatus: "pending", lastMessageEventId: "$2", lastMessageClientId: undefined, lastMessageRowTs: undefined,
    });
    await advance(1000, 100);
    expect(shown()).toEqual({ chat: ["hello (sent)"], list: "hello (sending)", top: "Group" });
    store.setChatDbKit({ ...kit });
    await advance(1000, 100);
    expectShown("hello (sent)");
  });

  it("a message the server refuses is marked as failed in both places", async () => {
    await open();
    const answer = Promise.withResolvers<void>();
    server.beforeStoring = async () => { await answer.promise; throw Object.assign(new Error("Forbidden"), { errcode: "M_FORBIDDEN", httpStatus: 403 }); };
    await send("hello");
    await refresh();
    answer.resolve();
    await advance(10 * MINUTE, 10_000);
    expectShown("hello (failed)");
    await refresh();
    expectShown("hello (failed)");
  });
});
