// @vitest-environment happy-dom
/**
 * History continuity in Dexie (plan docs/plans/2026-09-28-chat-open-local-first.md,
 * stage 3): holes left by limited syncs are marked on the room and closed by
 * the background backfill; scroll-up pages `/messages` from the token stored
 * in Dexie instead of growing the SDK's in-memory timeline.
 * Real Dexie on fake-indexeddb; the Matrix SDK is a fake.
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { useChatStore } from "./chat-store";
import { makeRoom } from "@/test-utils";
import { ChatDatabase, type LocalMessage, type LocalRoom } from "@/shared/lib/local-db/schema";
import { MessageRepository } from "@/shared/lib/local-db/message-repository";
import { RoomRepository } from "@/shared/lib/local-db/room-repository";
import { UserRepository } from "@/shared/lib/local-db/user-repository";
import { EventWriter } from "@/shared/lib/local-db/event-writer";
import { MessageType } from "./types";
import { useAuthStore } from "@/entities/auth/model/stores";
import { hexEncode } from "@/shared/lib/matrix/functions";
import { withSendId } from "@/shared/lib/matrix/event-sender";
import { afterOpenChat } from "@/shared/lib/open-chat-first";

const ROOM = "!a:s";
type Raw = Record<string, unknown>;

const text = (id: string, ts: number): Raw => ({
  type: "m.room.message", content: { msgtype: "m.text", body: `body ${id}` }, event_id: id, sender: "@peer:s", origin_server_ts: ts, room_id: ROOM,
});
const reaction = (id: string, target: string, ts: number): Raw => ({
  type: "m.reaction", content: { "m.relates_to": { rel_type: "m.annotation", event_id: target, key: "👍" } }, event_id: id, sender: "@peer:s", origin_server_ts: ts,
});

/** False: the SDK has not read its copy of the account yet. */
let isInSdk = true;
/** "SYNCING": the server has answered since the start. */
let sdkState = "SYNCING";
let liveEvents: Raw[] = [];
let liveBackToken: string | null = null;
let pages: Record<string, { chunk: Raw[]; end: string | null; after?: Promise<void> }> = {};
const fetchMessagesPage = vi.fn(async (_room: string, from: string | null, _limit: number) => {
  const page = pages[from ?? "newest"];
  if (!page) throw new Error(`no page ${from}`);
  await page.after;
  return { chunk: page.chunk.map((e) => ({ ...e })), end: page.end };
});
const fetchTokenBefore = vi.fn(async (_room: string, _eventId: string): Promise<string | null> => "ctx0");
const scrollback = vi.fn(async () => {});

const matrixRoom = () => ({
  roomId: ROOM,
  findEventById: (id: string) => liveEvents.find((event) => event.event_id === id),
  getLiveTimeline: () => ({
    getEvents: () => liveEvents.map((e) => ({ event: e })),
    getPaginationToken: () => liveBackToken,
  }),
  currentState: { getStateEvents: () => null },
  oldState: { paginationToken: liveBackToken },
  getMyMembership: () => "join",
});

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => ({
    getRoom: vi.fn(() => (isInSdk ? matrixRoom() : null)),
    getRooms: vi.fn(() => [matrixRoom()]),
    isReady: vi.fn(() => true),
    getSyncState: vi.fn(() => sdkState),
    getUserId: vi.fn(() => "@me:s"),
    getRoomAccountData: vi.fn(() => null),
    getIgnoredMatrixUserIds: vi.fn(() => [] as string[]),
    matrixId: vi.fn((id: string) => id),
    isMe: vi.fn((id: string) => id === "@me:s"),
    scrollback,
    fetchMessagesPage,
    fetchTokenBefore,
  })),
  MatrixClientService: vi.fn(),
  resetMatrixClientService: vi.fn(),
}));

vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(() => Promise.resolve()),
  getCachedRooms: vi.fn(() => Promise.resolve([])),
  cacheMessages: vi.fn(() => Promise.resolve()),
  getCachedMessages: vi.fn(() => Promise.resolve([])),
  getCacheTimestamp: vi.fn(() => Promise.resolve(null)),
}));

let db: ChatDatabase;
let rooms: RoomRepository;
let messages: MessageRepository;
let writer: EventWriter;
let store: ReturnType<typeof useChatStore>;

const storedRow = (eventId: string, ts: number): LocalMessage => ({
  eventId, clientId: `srv_${eventId}`, roomId: ROOM, senderId: "peer", content: `body ${eventId}`,
  timestamp: ts, type: MessageType.text, status: "synced", version: 1, softDeleted: false,
});

const roomRow = (extra: Partial<LocalRoom> = {}): LocalRoom => ({
  id: ROOM, name: "a", avatar: "", isGroup: true, members: [], membership: "join", unreadCount: 0,
  updatedAt: 0, syncedAt: 0, hasMoreHistory: true, lastReadInboundTs: 0, lastReadOutboundTs: 0,
  isDeleted: false, deletedAt: null, deleteReason: null, ...extra,
} as LocalRoom);

const storedIds = async () => (await db.messages.where("roomId").equals(ROOM).toArray()).map((m) => m.eventId).sort();
const room = () => db.rooms.get(ROOM);

/** The store reads the rooms into memory once; later changes arrive with a delay. */
const reloadRooms = async (...rows: LocalRoom[]) => {
  await db.rooms.bulkPut(rows);
  store.setChatDbKit({ ...store.chatDbKitRef! });
  await vi.waitFor(() => expect(store.dexieRoomsReady).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 20));
};

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db = new ChatDatabase(`test-continuity-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await db.open();
  messages = new MessageRepository(db, { address: "me", getMatrixId: () => "@me:s" });
  rooms = new RoomRepository(db);
  writer = new EventWriter(db, messages, rooms, new UserRepository(db));
  isInSdk = true;
  sdkState = "SYNCING";
  liveEvents = [];
  liveBackToken = null;
  pages = {};
  fetchMessagesPage.mockClear();
  fetchTokenBefore.mockClear();
  scrollback.mockClear();

  setActivePinia(createTestingPinia({ stubActions: false }));
  store = useChatStore();
  store.rooms = [makeRoom({ id: ROOM })];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store.setChatDbKit({ db, messages, rooms, eventWriter: writer, retryRoomDecryption: vi.fn() } as any);
  store.initialSyncStatus = "ready";
  await db.rooms.put(roomRow());
});

afterEach(async () => {
  store.cleanup(); // its sidebar timer would fire after the test environment is gone
  vi.restoreAllMocks();
  await db.delete();
});

describe("marking holes", () => {
  it("a chat of an earlier start that comes ahead of the first sync gets what it missed", async () => {
    store.initialSyncStatus = "loading";
    await db.messages.bulkAdd([storedRow("$old", 100)]);
    await db.rooms.update(ROOM, { lastMessageTimestamp: 100, lastMessagePreview: "body $old", lastMessageEventId: "$old" });
    liveEvents = [text("$n1", 1_000), text("$n2", 1_100)];
    liveBackToken = "t0";
    pages = { t0: { chunk: [text("$g1", 500), text("$old", 100)], end: "t1" } };

    store.addNewestChats([ROOM]);
    await vi.waitFor(async () => expect(await storedIds()).toEqual(["$g1", "$n1", "$n2", "$old"]), { timeout: 4_000 });
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect((await room())?.lastMessagePreview).toBe("body $n2");
  });

  it("Room.timelineReset marks the hole with the new live timeline's back token", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "t0";
    pages = { t0: { chunk: [text("$g1", 500), text("$old", 100)], end: "t1" } };
    store.setVisibleSidebarRooms([ROOM]);

    store.handleTimelineReset(ROOM, "t0");

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null)); // marked, then closed by the backfill
    expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "t0", 50);
    expect(await storedIds()).toContain("$g1");
  });

  it("marks a hole found on an upgraded install once, and never clears it by itself", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n2", 1_100)]);
    liveEvents = [text("$n1", 1_000), text("$n2", 1_100)];
    liveBackToken = "b0";

    await expect(store.checkHistoryContinuity(ROOM)).resolves.toBe(true);
    expect((await room())?.gapToken).toBe("b0");
    expect((await room())?.gapBeforeTs).toBe(1_000);

    liveBackToken = "b1";
    await store.checkHistoryContinuity(ROOM);
    expect((await room())?.gapToken).toBe("b0");
  });

  it("does not call history that was never loaded a hole", async () => {
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";
    await store.checkHistoryContinuity(ROOM);
    expect((await room())?.gapToken ?? null).toBe(null);
  });
});

describe("backfill", () => {
  beforeEach(async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000 });
  });

  it("pages back until it reaches stored history, writes only new events, clears the hole", async () => {
    pages = {
      t0: { chunk: [text("$g3", 900), reaction("$r", "$g1", 950), text("$g2", 800)], end: "t1" },
      t1: { chunk: [text("$g1", 700), text("$old", 100)], end: "t2" },
    };

    store.backfillRoom(ROOM);

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(fetchMessagesPage).toHaveBeenCalledTimes(2);
    expect(await storedIds()).toEqual(["$g1", "$g2", "$g3", "$n1", "$old"]);
    // The reaction came a page before its message and still landed on it.
    const g1 = await messages.getByEventId("$g1");
    expect(g1?.reactions?.["👍"]?.count).toBe(1);
  });

  it("keeps the hole marked when a page fails", async () => {
    pages = {};
    store.backfillRoom(ROOM);
    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect((await room())?.gapToken).toBe("t0");
  });

  it("does not write messages from before a history clear", async () => {
    writer.setClearedAtTs(ROOM, 750);
    pages = { t0: { chunk: [text("$g2", 800), text("$g1", 700)], end: "t1" } };

    store.backfillRoom(ROOM);

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    const ids = await storedIds();
    expect(ids).toContain("$g2");
    expect(ids).not.toContain("$g1");
    expect(fetchMessagesPage).toHaveBeenCalledTimes(1);
  });
});

describe("scroll-up from the stored token", () => {
  beforeEach(() => {
    store.activeRoomId = ROOM;
  });

  it("after a restart pages from the token saved in Dexie, not from the SDK timeline", async () => {
    await db.rooms.update(ROOM, { paginationToken: "p5" });
    pages = { p5: { chunk: [text("$h2", 200), text("$h1", 100)], end: "p6" } };

    await expect(store.loadMoreMessages(ROOM)).resolves.toBe(true);

    expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "p5", 50);
    expect(await storedIds()).toEqual(["$h1", "$h2"]);
    expect((await room())?.paginationToken).toBe("p6");
  });

  it("starts from /context of the oldest stored message the first time", async () => {
    await db.messages.bulkAdd([storedRow("$oldest", 100), storedRow("$newer", 200)]);
    pages = { ctx0: { chunk: [text("$h1", 50)], end: null } };

    await expect(store.loadMoreMessages(ROOM)).resolves.toBe(false); // start of the room

    expect(fetchTokenBefore).toHaveBeenCalledWith(ROOM, "$oldest");
    expect((await room())?.hasMoreHistory).toBe(false);
  });

  it("makes no request once the start of the room was reached", async () => {
    await db.rooms.update(ROOM, { hasMoreHistory: false, paginationToken: undefined });
    await expect(store.loadMoreMessages(ROOM)).resolves.toBe(false);
    expect(fetchMessagesPage).not.toHaveBeenCalled();
  });
});

describe("older history of the chat being opened", () => {
  const OTHER = "!b:s";

  it("starts from the SDK's token when its timeline begins with the oldest stored message", async () => {
    await db.messages.bulkAdd([storedRow("$n1", 1_000), storedRow("$n2", 1_100)]);
    liveEvents = [reaction("$r", "$h1", 900), text("$n1", 1_000), text("$n2", 1_100)];
    liveBackToken = "b0";
    pages = { b0: { chunk: [text("$h1", 500)], end: null } };
    store.activeRoomId = ROOM;

    await store.prefetchNextBatch(ROOM);

    expect(fetchTokenBefore).not.toHaveBeenCalled(); // one round trip less
    expect(await storedIds()).toContain("$h1");
  });

  it("asks the server where to start when Dexie reaches further back than the SDK", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";
    pages = { ctx0: { chunk: [text("$h1", 50)], end: null } };
    store.activeRoomId = ROOM;

    await store.prefetchNextBatch(ROOM);

    expect(fetchTokenBefore).toHaveBeenCalledWith(ROOM, "$old");
    expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "ctx0", 50);
  });

  it("stores the newest messages of a page before the rest, and only for the chat on screen", async () => {
    const page = Array.from({ length: 30 }, (_, i) => text(`$h${30 - i}`, 530 - i)); // newest first
    pages = { p1: { chunk: page, end: null } };
    const writes = vi.spyOn(writer, "writeMessages");
    const written = () => writes.mock.calls.map(([rows]) => rows.map((r) => r.eventId));
    await db.rooms.update(ROOM, { paginationToken: "p1" });

    store.activeRoomId = ROOM;
    await store.prefetchNextBatch(ROOM);
    expect(written().map((ids) => ids.length)).toEqual([12, 18]);
    expect(written()[0]).toEqual(Array.from({ length: 12 }, (_, i) => `$h${19 + i}`));

    await db.messages.clear();
    writes.mockClear();
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    await db.rooms.update(ROOM, { gapToken: "p1", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    store.activeRoomId = null;
    store.backfillRoom(ROOM);
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(written().map((ids) => ids.length)).toEqual([30]);
  });

  it("fills in the reply preview when the quoted message follows in the second part", async () => {
    const reply = text("$reply", 900);
    (reply.content as Raw)["m.relates_to"] = { "m.in_reply_to": { event_id: "$quoted" } };
    const between = Array.from({ length: 20 }, (_, i) => text(`$x${i}`, 800 - i));
    pages = { p1: { chunk: [reply, ...between, text("$quoted", 500)], end: null } };
    await db.rooms.update(ROOM, { paginationToken: "p1" });
    store.activeRoomId = ROOM;

    await store.prefetchNextBatch(ROOM);

    await vi.waitFor(async () => expect((await messages.getByEventId("$reply"))?.replyTo)
      .toMatchObject({ id: "$quoted", senderId: "peer", content: "body $quoted" }));
  });

  it("fetches a second page when the window has room for the first", async () => {
    await db.messages.bulkAdd([storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";
    pages = {
      b0: { chunk: [text("$h2", 500)], end: "b1" },
      b1: { chunk: [text("$h1", 400)], end: "b2" },
    };
    store.activeRoomId = ROOM;

    await expect(store.prefetchNextBatch(ROOM)).resolves.toBe(true);

    expect(await storedIds()).toEqual(["$h1", "$h2", "$n1"]);
    expect((await room())?.paginationToken).toBe("b2");
  });

  it("asks for a short first page as soon as the stored rows are read, and uses it once", async () => {
    await db.messages.bulkAdd([storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";
    pages = {
      b0: { chunk: [text("$h2", 500)], end: "b1" },
      b1: { chunk: [text("$h1", 400)], end: null },
    };

    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "b0", 20));
    expect(await storedIds()).toEqual(["$n1"]); // stored after the chat is on screen

    await store.prefetchNextBatch(ROOM);
    expect(await storedIds()).toEqual(["$h1", "$h2", "$n1"]);
    expect(fetchMessagesPage.mock.calls.map(([, from, limit]) => [from, limit])).toEqual([["b0", 20], ["b1", 50]]);
  });

  it("asks again when the early request failed", async () => {
    await db.messages.bulkAdd([storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0"; // no such page yet: the request fails
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalledTimes(1));

    pages = { b0: { chunk: [text("$h1", 500)], end: null } };
    await store.prefetchNextBatch(ROOM);
    expect(await storedIds()).toEqual(["$h1", "$n1"]);
  });

  it("asks for the hole after the newest messages first, before anything older or of other chats", async () => {
    await reloadRooms(
      roomRow({ gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100, paginationToken: "p0" }),
      roomRow({ id: OTHER, gapToken: "o0", gapBeforeTs: 1_000, gapAnchorTs: 100 }),
    );
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    let release = () => {};
    pages = {
      t0: { chunk: [text("$g1", 500), text("$old", 100)], end: "t1", after: new Promise((resolve) => { release = resolve; }) },
      o0: { chunk: [{ ...text("$o1", 100), room_id: OTHER }], end: null },
      p0: { chunk: [text("$h1", 50)], end: null },
    };
    const requests = () => fetchMessagesPage.mock.calls.map(([, from, limit]) => [from, limit]);

    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(requests()).toEqual([["t0", 20]]));
    store.endRoomOpenQuiet();
    store.backfillRoom(OTHER);
    const older = store.prefetchNextBatch(ROOM);
    await store.refreshOpenedRoom(ROOM);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests()).toEqual([["t0", 20]]);

    release();
    await older;
    await vi.waitFor(async () => {
      expect((await room())?.gapToken).toBe(null);
      expect((await db.rooms.get(OTHER))?.gapToken).toBe(null);
    });
    expect(requests().sort()).toEqual([["o0", 50], ["p0", 50], ["t0", 20]]);
    expect(await storedIds()).toEqual(["$g1", "$h1", "$n1", "$old"]);
  });

  it.each([
    ["has a screen of rows", 20, {}],
    ["is complete", 1, { hasMoreHistory: false }],
    ["has a screen of rows after its hole", 20, { gapToken: "t0", gapBeforeTs: 1_000 }],
    ["is only an invitation", 0, { membership: "invite" as const }],
  ])("asks for no first page when the chat %s", async (_why, count, extra) => {
    await reloadRooms(roomRow(extra));
    await db.messages.bulkAdd(Array.from({ length: count }, (_, i) => storedRow(`$n${i}`, 1_000 + i)));
    liveBackToken = "b0";
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(store.activeMessagesRoomId).toBe(ROOM));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMessagesPage).not.toHaveBeenCalled();
  });

  it("loads while the previous chat is still loading, and asks for a page only once", async () => {
    await reloadRooms(roomRow({ paginationToken: "pa" }), roomRow({ id: OTHER, paginationToken: "pb" }));
    let release = () => {};
    pages = {
      pa: { chunk: [text("$a1", 500)], end: "pa2", after: new Promise((resolve) => { release = resolve; }) },
      pa2: { chunk: [], end: null },
      pb: { chunk: [{ ...text("$b1", 500), room_id: OTHER }], end: null },
    };
    const asked = (token: string) => fetchMessagesPage.mock.calls.filter(([, from]) => from === token).length;

    store.setActiveRoom(ROOM);
    const first = store.prefetchNextBatch(ROOM);
    await vi.waitFor(() => expect(asked("pa")).toBe(1));

    // It used to answer "a prefetch is running" and stay at the messages of the first sync.
    store.setActiveRoom(OTHER);
    await store.prefetchNextBatch(OTHER);
    expect(await messages.getByEventId("$b1")).toBeTruthy();

    store.setActiveRoom(ROOM); // back again while its page is still on the way
    const again = store.prefetchNextBatch(ROOM);
    release();
    await Promise.all([first, again]);
    expect(await messages.getByEventId("$a1")).toBeTruthy();
    expect(asked("pa")).toBe(1);
  });
});

describe("a chat opened before the SDK has read it", () => {
  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    isInSdk = false;
    liveEvents = [text("$n1", 1_000), text("$n2", 1_100)];
    liveBackToken = "b0";
    pages = {
      b0: { chunk: [text("$h2", 500)], end: "b1" },
      b1: { chunk: [text("$h1", 400)], end: "b2" },
    };
    await db.messages.bulkAdd([storedRow("$n1", 1_000)]);
  });

  /** On screen with its stored rows; the reveal has asked for older messages. */
  const openChat = async () => {
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(store.activeMessagesRoomId).toBe(ROOM));
    const older = store.prefetchNextBatch(ROOM);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fetchMessagesPage).not.toHaveBeenCalled();
    return { older };
  };

  // vi.waitFor gives up after a second.
  it("gets what sync brought and one page of older messages the moment the room is there", async () => {
    const { older } = await openChat();
    isInSdk = true;

    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "b0", 20));
    await expect(older).resolves.toBe(true); // there is more to scroll to
    await vi.waitFor(async () => expect(await storedIds()).toEqual(["$h1", "$h2", "$n1", "$n2"]));
    expect(fetchMessagesPage.mock.calls.map(([, from]) => from)).toEqual(["b0", "b1"]);
    expect(scrollback).not.toHaveBeenCalled(); // the same messages once more
  });

  it("asks for a hole once, though the backfill does not wait for the SDK", async () => {
    await reloadRooms(roomRow({ gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100, hasMoreHistory: false }));
    await db.messages.add(storedRow("$old", 100));
    pages = { t0: { chunk: [text("$g1", 500), text("$old", 100)], end: "t1" } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(store.activeMessagesRoomId).toBe(ROOM));
    store.endRoomOpenQuiet();
    store.backfillRoom(ROOM);
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    isInSdk = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fetchMessagesPage.mock.calls.map(([, from]) => from)).toEqual(["t0"]);
  });

  it("asks the server when neither Dexie nor sync has a message", async () => {
    await db.messages.clear();
    liveEvents = [];
    await openChat();
    isInSdk = true;
    await vi.waitFor(() => expect(scrollback).toHaveBeenCalled());
  });

  it.each([
    ["left", () => store.setActiveRoom(null)],
    ["signed out", () => store.cleanup()],
  ])("asks for nothing once the user %s", async (_why, leave) => {
    const { older } = await openChat();
    leave();
    isInSdk = true;
    await expect(older).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fetchMessagesPage).not.toHaveBeenCalled();
  });
});

describe("a chat opened before the first answer of the server", () => {
  /** Messages with these numbers, the newest first. */
  const page = (newest: number, oldest: number) =>
    Array.from({ length: newest - oldest + 1 }, (_, i) => text(`$n${newest - i}`, 1_000 + newest - i));
  const requests = () => fetchMessagesPage.mock.calls.map(([, from, limit]) => [from, limit]);
  const rest = () => new Promise((resolve) => setTimeout(resolve, 50));
  const ids = (newest: number, oldest: number) => page(newest, oldest).map((e) => e.event_id).sort();

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    sdkState = "PREPARED";
    await db.messages.bulkAdd([storedRow("$n11", 1_011), storedRow("$n12", 1_012)]);
    liveEvents = page(12, 11).reverse();
    liveBackToken = "b0";
  });

  it("gets what is new in it at once", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    pages = { newest: { chunk: page(14, 11), end: "p0" } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toEqual(ids(14, 11)));
    expect((await room())?.lastMessageEventId).toBe("$n14"); // for the list
    await rest();
    expect(requests()).toEqual([[null, 20]]);
    expect((await room())?.hasMoreHistory).toBe(false);
  });

  it("takes the older messages that fill the screen from the same page", async () => {
    await reloadRooms(roomRow());
    pages = { newest: { chunk: page(14, 5), end: "p1" }, p1: { chunk: page(4, 3), end: "p2" } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect((await room())?.paginationToken).toBe("p1"));
    expect(await storedIds()).toEqual(ids(14, 5));
    await store.prefetchNextBatch(ROOM);
    expect(await storedIds()).toEqual(ids(14, 3));
    expect(requests()).toEqual([[null, 20], ["p1", 50]]);
    expect((await room())?.paginationToken).toBe("p2");
  });

  it("closes the hole behind them when more is new than a page has", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    pages = { newest: { chunk: page(50, 31), end: "p1" }, p1: { chunk: page(30, 11), end: "p2" } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toEqual([...ids(12, 11), ...ids(50, 31)]));
    store.endRoomOpenQuiet();
    await vi.waitFor(async () => expect(await storedIds()).toEqual(ids(50, 11)));
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(requests()).toEqual([[null, 20], ["p1", 50]]);
  });

  it("knows of that hole before it stores them", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    pages = { newest: { chunk: page(50, 31), end: "p1" } };
    vi.spyOn(writer, "writeMessages").mockRejectedValue(new Error("closed"));
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await room()).toMatchObject({ gapToken: "p1", gapBeforeTs: 1_031, gapAnchorTs: 1_012 }));
  });

  it("misses nothing when the answer comes while that hole is being closed", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    let release = () => {};
    pages = {
      newest: { chunk: page(40, 31), end: "p1" },
      p1: { chunk: page(30, 21), end: "p2", after: new Promise((resolve) => { release = resolve; }) },
      p2: { chunk: page(20, 11), end: "p3" },
      t0: { chunk: page(48, 29), end: "t1" },
      t1: { chunk: page(28, 11), end: "t2" },
    };
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toContain("$n40"));
    store.endRoomOpenQuiet();
    await vi.waitFor(() => expect(requests()).toEqual([[null, 20], ["p1", 50]]));

    sdkState = "SYNCING";
    liveEvents = page(50, 49).reverse(); // the answer has the last two
    store.handleTimelineReset(ROOM, "t0");
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe("t0"));
    release();
    await vi.waitFor(async () => expect(await storedIds()).toEqual(ids(50, 11)));
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
  });

  it("leaves it to the answer when that came first", async () => {
    let release = () => {};
    pages = { newest: { chunk: page(50, 31), end: "p1", after: new Promise((resolve) => { release = resolve; }) } };
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(requests()).toEqual([[null, 20]]));
    await rooms.setGap(ROOM, "t0", { beforeTs: 1_055, anchorTs: 1_012 });
    release();
    await rest();
    expect(await storedIds()).toEqual(["$n11", "$n12"]);
    expect((await room())?.gapToken).toBe("t0");
  });

  it("stores the page in one write, or the app could be closed with a hole in it", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    pages = { newest: { chunk: page(30, 12), end: "p1" } };
    const writes = vi.spyOn(writer, "writeMessages");
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toEqual(ids(30, 11)));
    expect(writes.mock.calls.map(([messages]) => messages.length)).toEqual([18]);
  });

  it("has each message once when the answer brings them at the same moment", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    pages = { newest: { chunk: page(14, 11), end: null } };
    store.setActiveRoom(ROOM);
    for (const event of page(14, 13).reverse()) void store.handleTimelineEvent(event, ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toContain("$n14"));
    await rest();
    await writer.flushWriteBuffer();
    expect(await storedIds()).toEqual(ids(14, 11));
  });

  it("stops at a message whose key only the answer brings", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    const encrypted = { ...text("$n15", 1_015), content: { msgtype: "m.encrypted", body: "", hash: "new" } };
    pages = { newest: { chunk: [...page(16, 16), encrypted, ...page(14, 11)], end: null } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(async () => expect(await storedIds()).toContain("$n14"));
    await rest();
    expect(await storedIds()).toEqual(ids(14, 11));
  });

  it("waits until the SDK knows the chat", async () => {
    await reloadRooms(roomRow({ hasMoreHistory: false }));
    isInSdk = false;
    pages = { newest: { chunk: page(13, 11), end: null } };
    store.setActiveRoom(ROOM);
    await rest();
    expect(fetchMessagesPage).not.toHaveBeenCalled();
    isInSdk = true;
    await vi.waitFor(async () => expect(await storedIds()).toContain("$n13"));
  });

  it("asks for older messages alone when the server has answered", async () => {
    await reloadRooms(roomRow());
    sdkState = "SYNCING";
    pages = { b0: { chunk: page(10, 9), end: null } };
    store.setActiveRoom(ROOM);
    await store.prefetchNextBatch(ROOM);
    await rest();
    expect(requests().every(([from]) => from === "b0")).toBe(true);
    expect(await storedIds()).toEqual(ids(12, 9));
  });

  it("asks for older messages when the page ends among the stored ones", async () => {
    await reloadRooms(roomRow());
    pages = { newest: { chunk: page(14, 12), end: "p1" }, b0: { chunk: page(10, 9), end: null } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(requests()).toEqual([[null, 20], ["b0", 20]]));
    await store.prefetchNextBatch(ROOM);
    expect(await storedIds()).toEqual(ids(14, 9));
  });

  it("asks for nothing more when the chat was closed meanwhile", async () => {
    await reloadRooms(roomRow());
    let arrive = () => {};
    pages = {
      newest: { chunk: page(12, 12), end: "p1", after: new Promise((resolve) => { arrive = resolve; }) },
      b0: { chunk: page(10, 9), end: null },
    };
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(requests()).toEqual([[null, 20]]));
    const older = store.prefetchNextBatch(ROOM);
    await rest();
    store.setActiveRoom(null);
    arrive();
    await older;
    expect(requests()).toEqual([[null, 20]]);
    expect(scrollback).not.toHaveBeenCalled();
  });

  it("asks for older messages also when the newest cannot be had", async () => {
    await reloadRooms(roomRow());
    pages = { b0: { chunk: page(10, 9), end: null } };
    store.setActiveRoom(ROOM);
    await vi.waitFor(() => expect(requests()).toEqual([[null, 20], ["b0", 20]]));
    await store.prefetchNextBatch(ROOM);
    expect(await storedIds()).toEqual(ids(12, 9));
  });
});

describe("the rest of the saved account waits for the opened chat", () => {
  beforeEach(() => afterOpenChat()); // of the tests before

  const isWaiting = async () => {
    let over = false;
    void afterOpenChat().then(() => { over = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return !over;
  };

  it("until that is on screen, and again while the messages that fill the screen are stored", async () => {
    await db.messages.bulkAdd([storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";
    let arrive = () => {};
    pages = {
      b0: { chunk: [text("$h2", 500)], end: "b1", after: new Promise((resolve) => { arrive = resolve; }) },
      b1: { chunk: [text("$h1", 400)], end: null },
    };
    const writeMessages = writer.writeMessages.bind(writer);
    const writes: Array<() => void> = [];
    vi.spyOn(writer, "writeMessages").mockImplementation(async (parsed) => {
      await new Promise<void>((resolve) => { writes.push(resolve); });
      return writeMessages(parsed);
    });

    store.setActiveRoom(ROOM);
    expect(await isWaiting()).toBe(true);
    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalledWith(ROOM, "b0", 20));
    store.endRoomOpenQuiet();
    const older = store.prefetchNextBatch(ROOM);
    expect(await isWaiting()).toBe(false); // the page is still on its way

    arrive();
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(await isWaiting()).toBe(true);
    writes[0]();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(await isWaiting()).toBe(false); // the page after it lies above the screen
    writes[1]();
    await older;
  });

  it("but not when the chat itself is still to come", async () => {
    isInSdk = false;
    store.setActiveRoom(ROOM);
    expect(await isWaiting()).toBe(false);
  });
});

describe("review follow-ups", () => {
  it("keeps a simultaneous message from another device while this device is sending", async () => {
    const pending = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "same" });
    await store.handleTimelineEvent({
      ...text("$other", pending.timestamp), sender: "@me:s",
      content: withSendId({ msgtype: "m.text", body: "same" }, crypto.randomUUID()),
    }, ROOM);
    await writer.flushWriteBuffer();
    expect(await messages.getByClientId(pending.clientId)).toMatchObject({ status: "pending", eventId: null });
    expect(await messages.getByEventId("$other")).toMatchObject({ content: "same" });
  });

  it.each(["live", "history"])("correlates a delayed %s echo without unsigned.transaction_id only by its own send ID", async mode => {
    const pending = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "same" });
    const second = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "same" });
    const echo = {
      ...text("$confirmed", pending.timestamp + 90_000), sender: "@me:s",
      content: withSendId({ msgtype: "m.text", body: "same" }, pending.clientId),
    };
    if (mode === "live") {
      await store.handleTimelineEvent(echo, ROOM);
      await writer.flushWriteBuffer();
    } else {
      store.activeRoomId = ROOM;
      await db.rooms.update(ROOM, { paginationToken: "page" });
      pages = { page: { chunk: [echo], end: null } };
      await store.loadMoreMessages(ROOM);
    }
    expect(await messages.getByClientId(pending.clientId)).toMatchObject({ status: "synced", eventId: "$confirmed" });
    expect(await messages.getByClientId(second.clientId)).toMatchObject({ status: "pending", eventId: null });
    expect(await db.messages.count()).toBe(2);
  });

  it.each(["live", "history"])("retains the authenticated author of a pending %s echo across a database reopen", async (mode) => {
    const pending = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "mine" });
    // Simulate an optimistic row saved before the full author field existed.
    await db.messages.update(pending.localId!, { senderMatrixId: undefined });
    const echo = { ...text("$sent", 300), sender: "@me:s", unsigned: { transaction_id: pending.clientId } };
    if (mode === "live") {
      await store.handleTimelineEvent(echo, ROOM);
    } else {
      await db.messages.add(storedRow("$anchor", 500));
      store.activeRoomId = ROOM;
      await db.rooms.update(ROOM, { paginationToken: "page" });
      pages = { page: { chunk: [echo], end: null } };
      await store.loadMoreMessages(ROOM);
    }
    db.close();
    await db.open();
    expect(await messages.getByClientId(pending.clientId)).toMatchObject({
      eventId: "$sent", senderMatrixId: "@me:s", content: "mine",
    });
    expect(await db.messages.where("eventId").equals("$sent").count()).toBe(1);
    const coldWriter = new EventWriter(db, messages, rooms, new UserRepository(db));
    await expect(coldWriter.writeEdit(ROOM, {
      targetEventId: "$sent", senderMatrixId: "@me:s", newContent: "updated",
    })).resolves.toBe(true);
    expect((await messages.getByClientId(pending.clientId))?.content).toBe("updated");
  });

  it.each(["live", "history"])("keeps another sender's %s event separate from an outgoing transaction", async (mode) => {
    const pending = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "mine" });
    const other = { ...text("$another", 300), sender: "@me:another.example", unsigned: { transaction_id: pending.clientId } };
    if (mode === "live") {
      await store.handleTimelineEvent(other, ROOM);
      await writer.flushWriteBuffer();
    } else {
      await db.messages.add(storedRow("$anchor", 500));
      store.activeRoomId = ROOM;
      await db.rooms.update(ROOM, { paginationToken: "page" });
      pages = { page: { chunk: [other], end: null } };
      await store.loadMoreMessages(ROOM);
    }
    expect((await messages.getByClientId(pending.clientId))?.eventId).toBeNull();
    expect((await messages.getByEventId("$another"))?.clientId).toBe("srv_$another");
  });

  it("does not give a new history row the transaction key of a local row in another room", async () => {
    const pending = await messages.createLocal({ roomId: "!other:s", senderId: "me", content: "mine" });
    const echo = { ...text("$elsewhere", 300), sender: "@me:s", unsigned: { transaction_id: pending.clientId } };
    store.activeRoomId = ROOM;
    await db.rooms.update(ROOM, { paginationToken: "page" });
    pages = { page: { chunk: [echo], end: null } };
    await store.loadMoreMessages(ROOM);
    expect(await db.messages.where("clientId").equals(pending.clientId).count()).toBe(1);
    expect((await messages.getByEventId("$elsewhere"))?.clientId).toBe("srv_$elsewhere");
  });

  it.each(["echo-first", "confirmation-first"])("retains the local author without a transaction in the %s order", async (order) => {
    const pending = await messages.createLocal({ roomId: ROOM, senderId: "me", content: "mine" });
    expect(pending.senderMatrixId).toBe("@me:s");
    // Legacy pending rows can first obtain their author from this device's send confirmation.
    await db.messages.update(pending.localId!, { senderMatrixId: undefined });
    const echo = { ...text("$sent", pending.timestamp), sender: "@me:s" };
    if (order === "echo-first") await store.handleTimelineEvent(echo, ROOM);
    await messages.confirmSent(pending.clientId, "$sent", ROOM);
    if (order === "confirmation-first") await store.handleTimelineEvent(echo, ROOM);
    db.close();
    await db.open();
    const coldWriter = new EventWriter(db, messages, rooms, new UserRepository(db));
    await expect(coldWriter.writeEdit(ROOM, {
      senderMatrixId: "@me:another.example", targetEventId: "$sent", newContent: "wrong",
    })).resolves.toBe(false);
    await expect(coldWriter.writeEdit(ROOM, {
      senderMatrixId: "@me:s", targetEventId: "$sent", newContent: "updated",
    })).resolves.toBe(true);
    expect((await messages.getByClientId(pending.clientId))?.content).toBe("updated");
  });

  const edit = (id: string, target: string, body: string, ts: number): Raw => ({
    type: "m.room.message",
    content: { msgtype: "m.text", body: `* ${body}`, "m.new_content": { msgtype: "m.text", body }, "m.relates_to": { rel_type: "m.replace", event_id: target } },
    event_id: id, sender: "@peer:s", origin_server_ts: ts,
  });

  it.each<[string, boolean]>([["@peer:s", true], ["@peer:other.example", false]])(
    "authorizes a live edit by %s using the original event of a legacy cached row",
    async (sender, accepted) => {
      await db.messages.add(storedRow("$legacy", 100));
      liveEvents = [text("$legacy", 100)];
      await store.handleTimelineEvent({ ...edit("$e", "$legacy", "revision", 200), sender }, ROOM);
      expect((await messages.getByEventId("$legacy"))?.content).toBe(accepted ? "revision" : "body $legacy");
    },
  );

  it("replays a deferred legacy edit when a later page contains only cached originals", async () => {
    await db.messages.bulkAdd([
      storedRow("$legacy", 100), { ...storedRow("$other", 110), content: "already decrypted" },
    ]);
    await store.handleTimelineEvent(edit("$e", "$legacy", "revision", 200), ROOM);
    expect((await messages.getByEventId("$legacy"))?.content).toBe("body $legacy");
    const writes = vi.spyOn(writer, "writeMessages");
    pages = { ctx0: { chunk: [text("$other", 110), text("$legacy", 100)], end: null } };
    await store.loadMoreMessages(ROOM);
    expect(await messages.getByEventId("$legacy")).toMatchObject({ senderMatrixId: "@peer:s", content: "revision" });
    expect(await messages.getByEventId("$other")).toMatchObject({ senderMatrixId: "@peer:s", content: "already decrypted" });
    expect(writes).not.toHaveBeenCalled();
  });

  it("requires the full Matrix author on a history page", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    pages = { t0: { chunk: [
      { ...edit("$e2", "$m", "unaccepted", 700), sender: "@peer:another.example" },
      edit("$e1", "$m", "author's revision", 600), text("$m", 500), text("$old", 100),
    ], end: null } };
    store.backfillRoom(ROOM);
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect((await messages.getByEventId("$m"))?.content).toBe("author's revision");
  });

  it("applies the newest of two edits from a newest-first page", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    pages = { t0: { chunk: [edit("$e2", "$m", "C", 700), edit("$e1", "$m", "B", 600), text("$m", 500), text("$old", 100)], end: "t1" } };

    store.backfillRoom(ROOM);

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect((await messages.getByEventId("$m"))?.content).toBe("C");
  });

  it("closes a hole at the anchor fixed when it was marked, not at rows written into it since", async () => {
    // $mid landed inside the hole later (e.g. an SDK scrollback of another load).
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$mid", 600), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    pages = {
      t0: { chunk: [text("$g2", 800), text("$mid", 600)], end: "t1" },
      t1: { chunk: [text("$g1", 400), text("$old", 100)], end: "t2" },
    };

    store.backfillRoom(ROOM);

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(fetchMessagesPage).toHaveBeenCalledTimes(2);
    expect(await storedIds()).toContain("$g1");
  });

  it("does not mark a hole when the oldest live event is stored but not decrypted", async () => {
    await db.messages.bulkAdd([
      storedRow("$old", 100),
      { ...storedRow("$n1", 1_000), content: "[encrypted]", decryptionStatus: "failed" },
    ]);
    liveEvents = [text("$n1", 1_000)];
    liveBackToken = "b0";

    await store.checkHistoryContinuity(ROOM);

    expect((await room())?.gapToken ?? null).toBe(null);
  });

  it("falls back to SDK scrollback when /context fails instead of ending the history", async () => {
    await db.messages.bulkAdd([storedRow("$oldest", 100)]);
    fetchTokenBefore.mockRejectedValueOnce(new Error("network down"));
    store.activeRoomId = ROOM;

    await store.loadMoreMessages(ROOM);

    const { getMatrixClientService } = await import("@/entities/matrix");
    // SDK scrollback was tried; the room still has history to page.
    expect((await room())?.hasMoreHistory).toBe(true);
    expect(getMatrixClientService).toHaveBeenCalled();
  });

  it("writes the SDK's unwritten events when a room is opened, without the queue", async () => {
    await db.messages.bulkAdd([storedRow("$old", 100)]);
    liveEvents = [text("$old", 100), text("$fresh", 2_000)];
    store.initialSyncStatus = "loading"; // the queue may not run yet
    store.activeRoomId = ROOM;

    await store.refreshOpenedRoom(ROOM);

    expect(await storedIds()).toContain("$fresh");
  });
});

describe("background backfill covers only warm rooms", () => {
  const PEER = "PPeerAddressForBackfillKeys1";

  beforeEach(async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    pages = { t0: { chunk: [text("$g1", 500), text("$old", 100)], end: "t1" } };
  });

  /** 30 fresher rooms push ROOM out of the recent set. */
  const makeRoomCold = async () => {
    await db.rooms.bulkPut(Array.from({ length: 30 }, (_, i) => roomRow({ id: `!fresh${i}:s`, updatedAt: 10_000 + i })));
    await vi.waitFor(() => expect(store.sortedRooms.length).toBeGreaterThanOrEqual(31));
  };

  it("marks the hole of a room that is not warm but does not page it", async () => {
    await makeRoomCold();
    await db.rooms.update(ROOM, { gapToken: null });
    liveBackToken = "t0";

    store.handleTimelineReset(ROOM, "t0");

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe("t0"));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMessagesPage).not.toHaveBeenCalled();
  });

  it("the post-sync check skips rooms that are not warm", async () => {
    await makeRoomCold();
    await store.scheduleContinuityChecks();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMessagesPage).not.toHaveBeenCalled();
    expect((await room())?.gapToken).toBe("t0");
  });

  it("the post-sync check backfills a visible room and preloads its peer keys in one batch", async () => {
    store.rooms = [makeRoom({ id: ROOM, members: [hexEncode(PEER)] })];
    const authStore = useAuthStore();
    const loadUsersInfo = vi.spyOn(authStore, "loadUsersInfo").mockResolvedValue(undefined);
    store.setVisibleSidebarRooms([ROOM]);

    await store.scheduleContinuityChecks();

    expect(loadUsersInfo).toHaveBeenCalledWith([PEER]);
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(await storedIds()).toContain("$g1");
  });

  it("the queue preloads peer keys before a pass, whoever queued the room", async () => {
    store.rooms = [makeRoom({ id: ROOM, members: [hexEncode(PEER)] })];
    const loadUsersInfo = vi.spyOn(useAuthStore(), "loadUsersInfo").mockResolvedValue(undefined);

    store.backfillRoom(ROOM);

    expect(loadUsersInfo).toHaveBeenCalledWith([PEER]);
    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    expect(await storedIds()).toContain("$g1");
  });
});

describe("second review follow-ups", () => {
  beforeEach(async () => {
    await db.messages.bulkAdd([storedRow("$old", 100), storedRow("$n1", 1_000)]);
    liveEvents = [text("$n1", 1_000)];
  });

  it("fixes the anchor it computed, so the next pass cannot pick a row it wrote", async () => {
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000 });
    pages = {}; // the page fails: the pass stops after computing the anchor
    store.backfillRoom(ROOM);
    await vi.waitFor(() => expect(fetchMessagesPage).toHaveBeenCalled());
    await vi.waitFor(async () => expect((await room())?.gapAnchorTs).toBe(100));
  });

  it("applies edits and reactions from the hole to messages stored before it", async () => {
    await db.rooms.update(ROOM, { gapToken: "t0", gapBeforeTs: 1_000, gapAnchorTs: 100 });
    await db.messages.update((await messages.getByEventId("$old"))!.localId!, {
      reactions: { "🔥": { count: 1, users: ["someone"] } },
    });
    pages = {
      t0: {
        chunk: [
          reaction("$r", "$old", 900),
          { type: "m.room.message", content: { msgtype: "m.text", body: "* fixed", "m.new_content": { msgtype: "m.text", body: "fixed" }, "m.relates_to": { rel_type: "m.replace", event_id: "$old" } }, event_id: "$e", sender: "@peer:s", origin_server_ts: 800 },
          text("$g", 500),
          text("$old", 100),
        ],
        end: "t1",
      },
    };

    store.backfillRoom(ROOM);

    await vi.waitFor(async () => expect((await room())?.gapToken).toBe(null));
    const old = await messages.getByEventId("$old");
    expect(old?.content).toBe("fixed");
    expect(Object.keys(old?.reactions ?? {}).sort()).toEqual(["👍", "🔥"]); // merged, not overwritten
  });
});

