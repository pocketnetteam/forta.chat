// @vitest-environment happy-dom
/**
 * Bastywin pairing messages in the chat: a small system line on every way a text
 * reaches the list — live /sync, history, late decryption — and never the code.
 * Real Dexie on fake-indexeddb; the Matrix SDK is a fake.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { makeRoom } from "@/test-utils";
import { ChatDatabase, type LocalRoom } from "@/shared/lib/local-db/schema";
import { MessageRepository } from "@/shared/lib/local-db/message-repository";
import { RoomRepository } from "@/shared/lib/local-db/room-repository";
import { UserRepository } from "@/shared/lib/local-db/user-repository";
import { EventWriter } from "@/shared/lib/local-db/event-writer";
import { DecryptionWorker } from "@/shared/lib/local-db/decryption-worker";
import { buildPairingLine, previewOfDecrypted } from "../../lib/pairing-line";
import { MessageType } from "../types";

const ROOM = "!pair:s";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
type Raw = Record<string, unknown>;

/** The body is the plaintext here; the fake crypto below hands it over as is. */
const encrypted = (id: string, sender: string, body: string, ts: number): Raw => ({
  type: "m.room.message", content: { msgtype: "m.encrypted", body }, event_id: id, sender, origin_server_ts: ts, room_id: ROOM,
});

let page: Raw[] = [];
let keysThere = true;
const matrixRoom = () => ({
  roomId: ROOM,
  findEventById: () => undefined,
  getLiveTimeline: () => ({ getEvents: () => [], getPaginationToken: () => null }),
  currentState: { getStateEvents: () => null },
  oldState: { paginationToken: null },
  getMyMembership: () => "join",
});
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => ({
    getRoom: vi.fn(() => matrixRoom()),
    getRooms: vi.fn(() => [matrixRoom()]),
    isReady: vi.fn(() => true),
    getSyncState: vi.fn(() => "SYNCING"),
    getUserId: vi.fn(() => "@me:s"),
    getRoomAccountData: vi.fn(() => null),
    getIgnoredMatrixUserIds: vi.fn(() => [] as string[]),
    matrixId: vi.fn((id: string) => id),
    isMe: vi.fn((id: string) => id === "@me:s"),
    scrollback: vi.fn(async () => {}),
    fetchMessagesPage: vi.fn(async () => ({ chunk: page.map((e) => ({ ...e })), end: null })),
    fetchTokenBefore: vi.fn(async () => "ctx0"),
  })),
  MatrixClientService: vi.fn(),
  resetMatrixClientService: vi.fn(),
}));
vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(async () => {}), getCachedRooms: vi.fn(async () => []),
  cacheMessages: vi.fn(async () => {}), getCachedMessages: vi.fn(async () => []),
  getCacheTimestamp: vi.fn(async () => null),
}));

import { useChatStore } from "../chat-store";

const roomCrypto = {
  decryptEvent: async (raw: Raw) => {
    if (!keysThere) throw new Error("emptykey");
    return { body: (raw.content as { body: string }).body, msgtype: "m.text" };
  },
  getKeysLoadState: () => (keysThere ? "loaded" : "loading"),
};

let db: ChatDatabase;
let messages: MessageRepository;
let rooms: RoomRepository;
let writer: EventWriter;
let store: ReturnType<typeof useChatStore>;

beforeEach(async () => {
  localStorage.clear();
  page = [];
  keysThere = true;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = new ChatDatabase(`test-pairing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await db.open();
  messages = new MessageRepository(db, { address: "me", getMatrixId: () => "@me:s" });
  rooms = new RoomRepository(db);
  writer = new EventWriter(db, messages, rooms, new UserRepository(db));
  setActivePinia(createTestingPinia({ stubActions: false }));
  store = useChatStore();
  store.rooms = [makeRoom({ id: ROOM })];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store.setChatDbKit({ db, messages, rooms, eventWriter: writer, retryRoomDecryption: vi.fn() } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store.setHelpers({ isTetatetChat: () => true } as any, { rooms: { [ROOM]: roomCrypto } } as any);
  store.initialSyncStatus = "ready";
  await db.rooms.put({
    id: ROOM, name: "Bastywin", avatar: "", isGroup: false, members: [], membership: "join", unreadCount: 0,
    updatedAt: 0, syncedAt: 0, hasMoreHistory: true, lastReadInboundTs: 0, lastReadOutboundTs: 0,
    isDeleted: false, deletedAt: null, deleteReason: null,
  } as LocalRoom);
});
afterEach(async () => {
  store.cleanup();
  vi.restoreAllMocks();
  await db.delete();
});

const row = (eventId: string) => messages.getByEventId(eventId);
const everythingStored = async () => JSON.stringify([await db.messages.toArray(), await db.rooms.toArray()]);
const receive = async (event: Raw) => {
  await store.handleTimelineEvent(event, ROOM);
  await writer.flushWriteBuffer();
};
const CONNECTED = { type: MessageType.system, content: "Bastywin", systemMeta: { template: "system.bastywinConnected", extra: { answer: "ok", sentence: "Welcome." } } };

describe("pairing messages in the chat", () => {
  it("live: a request made on another own device, then the answer", async () => {
    await receive(encrypted("$ask", "@me:s", `bastywin-pair:v1:${CODE}`, 100));
    expect(await row("$ask")).toMatchObject({ type: MessageType.system, content: "Bastywin", systemMeta: { template: "system.bastywinRequest" } });
    await receive(encrypted("$ok", "@pc:s", "bastywin-pair-ok:v1\nWelcome.", 200));
    expect(await row("$ok")).toMatchObject(CONNECTED);
    expect(await db.rooms.get(ROOM)).toMatchObject({ lastMessagePreview: "Bastywin", lastMessageSystemMeta: { template: "system.bastywinConnected" } });
    expect(await everythingStored()).not.toContain(CODE);
  });

  it("live: an answer nobody asked for is no Connected", async () => {
    await receive(encrypted("$ok", "@stranger:s", "bastywin-pair-ok:v1\nWelcome.", 200));
    expect(await row("$ok")).toMatchObject({ systemMeta: { template: "system.bastywinNotice" } });
  });

  it("live: a text the server could have written itself stays a text", async () => {
    await receive(encrypted("$ask", "@me:s", "bastywin-pair:v1:", 100));
    const plain = { ...encrypted("$ok", "@pc:s", "", 200), content: { msgtype: "m.text", body: "bastywin-pair-ok:v1\nWelcome." } };
    await receive(plain);
    expect(await row("$ok")).toMatchObject({ type: MessageType.text, content: "bastywin-pair-ok:v1\nWelcome." });
  });

  it("history: the same lines, the code never stored", async () => {
    store.activeRoomId = ROOM;
    await db.rooms.update(ROOM, { paginationToken: "p" });
    page = [
      encrypted("$ok", "@pc:s", "bastywin-pair-ok:v1\nWelcome.", 200),
      encrypted("$ask", "@me:s", `bastywin-pair:v1:${CODE}`, 100),
    ];
    await store.loadMoreMessages(ROOM);
    expect(await row("$ask")).toMatchObject({ type: MessageType.system, systemMeta: { template: "system.bastywinRequest" } });
    expect(await row("$ok")).toMatchObject({ type: MessageType.system });
    expect(await everythingStored()).not.toContain(CODE);
  });

  it("decrypted late: the placeholder turns into the line, in the chat and in the list", async () => {
    await receive(encrypted("$ask", "@me:s", "bastywin-pair:v1:", 100));
    keysThere = false;
    await receive(encrypted("$ok", "@pc:s", "bastywin-pair-ok:v1\nWelcome.", 200));
    expect(await row("$ok")).toMatchObject({ content: "[encrypted]", type: MessageType.text });

    keysThere = true;
    const worker = new DecryptionWorker(db, async () => roomCrypto as never, rooms, undefined, undefined, "me");
    expect(await worker.decryptMessageNow("$ok")).toBe(true);
    worker.dispose();
    expect(await row("$ok")).toMatchObject({ ...CONNECTED, decryptionStatus: "ok" });
    expect(await db.rooms.get(ROOM)).toMatchObject({
      lastMessageType: MessageType.system, lastMessagePreview: "Bastywin", lastMessageSystemMeta: { template: "system.bastywinConnected" },
    });
  });
});

describe("the helpers", () => {
  it("make a line of nothing but encrypted pairing messages", () => {
    expect(buildPairingLine(encrypted("$1", "@pc:s", "", 5), ROOM, "hello", false)).toBeNull();
    expect(buildPairingLine({ ...encrypted("$1", "@pc:s", "", 5), content: { msgtype: "m.text" } }, ROOM, "bastywin-pair:v1:", false)).toBeNull();
    expect(buildPairingLine(encrypted("$1", "@pc:s", "", 5), ROOM, "bastywin-pair:v1:", false)).toMatchObject({ id: "$1", senderId: "pc", timestamp: 5 });
  });

  it("show words instead of the technical text before the message was read", () => {
    expect(previewOfDecrypted("hello")).toBe("hello");
    expect(previewOfDecrypted("bastywin-pair-ok:v1\nWelcome.")).not.toMatch(/bastywin-pair|system\./);
  });
});
