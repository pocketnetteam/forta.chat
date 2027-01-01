// @vitest-environment happy-dom
/**
 * The chat list when the first /sync of a big account lands. The SDK reports
 * PREPARED and SYNCING in the same tick, and turning thousands of rooms into the
 * list takes tens of seconds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { watch } from "vue";
import { createTestingPinia } from "@pinia/testing";
import { hexEncode } from "@/shared/lib/matrix/functions";

const ME = `@${hexEncode("Meaddr")}:s`;
const makeRooms = (count: number) => Array.from({ length: count }, (_, i) => ({
  roomId: `!r${i}:s`,
  name: `Room ${i}`,
  selfMembership: "join",
  currentState: { getStateEvents: () => [] },
  getLiveTimeline: () => ({ getEvents: () => [] }),
  getUnreadNotificationCount: () => 0,
}));
const ROOMS = 120; // more than two of the 50-room steps
let sdkRooms = makeRooms(0);
/** False while the SDK works through the saved account, a few chats at a time. */
let allRooms = true;
let sdkState = "SYNCING";
const retryFirstSync = vi.fn();
const sendReadReceipt = vi.fn(async (_event: { getId(): string }) => true);
const kit = {
  client: { getUserId: () => ME },
  isTetatetChat: () => true,
  getRoomMembers: () => [{ userId: ME, membership: "join", rawDisplayName: "Me" }],
};
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    getUserId: () => ME,
    getRoom: (id: string) => sdkRooms.find((r) => r.roomId === id),
    getRooms: () => sdkRooms,
    isReady: () => true,
    hasAllRooms: () => allRooms,
    getRoomAccountData: () => null,
    getIgnoredMatrixUserIds: () => [],
    matrixId: (id: string) => id,
    isMe: () => false,
    getSyncState: () => sdkState,
    client: { pushRules: undefined },
    retryFirstSync,
    sendReadReceipt,
  }),
}));
/** Holds the build between two steps. */
let gate: Promise<void> | null = null;
vi.mock("@/shared/lib/yield-to-main", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/yield-to-main")>()),
  yieldToMain: () => gate ?? Promise.resolve(),
}));

import { useChatStore } from "../chat-store";

describe("the chat list after the first sync of a big account", () => {
  let store: ReturnType<typeof useChatStore>;
  const signIn = () => store.setHelpers(kit as never, { rooms: {} } as never);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const firstSyncLands = async () => {
    sdkRooms = makeRooms(ROOMS);
    store.refreshRooms("PREPARED");
    store.refreshRooms("SYNCING");
    await pass(200);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    sdkRooms = [];
    allRooms = true;
    sdkState = "SYNCING";
    gate = null;
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
  });
  afterEach(() => {
    store.cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is there after a load of minutes", async () => {
    signIn();
    await pass(200_000);
    await firstSyncLands();
    expect(store.sortedRooms).toHaveLength(ROOMS);
    expect(store.isRoomListLoading).toBe(false);
    expect(store.firstSyncProgress).toBeNull();
  });

  it("is loading, not empty, while it is being built", async () => {
    signIn();
    store.setFirstSyncProgress({ phase: "preparing", bytes: 1 });
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    await pass(200_000);
    await firstSyncLands();
    await pass(30_000);
    expect(store.isRoomListAuthoritativeEmpty).toBe(false);
    expect(store.isRoomListLoading).toBe(true);
    expect(store.firstSyncProgress?.phase).toBe("preparing");
    release();
    await pass(200);
    expect(store.sortedRooms).toHaveLength(ROOMS);
    expect(store.isRoomListLoading).toBe(false);
    expect(store.firstSyncProgress).toBeNull();
  });

  it("is not built from the part of the chats the SDK has so far", async () => {
    signIn();
    allRooms = false;
    sdkRooms = makeRooms(30);
    store.refreshRooms();
    await store.refreshRoomsNow();
    await pass(1_000);
    expect(store.sortedRooms).toHaveLength(0);
    allRooms = true;
    await firstSyncLands();
    expect(store.sortedRooms).toHaveLength(ROOMS);
  });

  it("has the newest chats while the first sync runs, and the others after it", async () => {
    signIn();
    store.setFirstSyncProgress({ phase: "waiting", bytes: 0 });
    const newest = async (count: number, ids: number[]) => {
      sdkRooms = makeRooms(count);
      store.addNewestChats(ids.map((i) => `!r${i}:s`));
      await pass(200);
      expect(store.sortedRooms).toHaveLength(count);
    };
    await newest(2, [0, 1]);
    await newest(3, [2]);
    expect(store.isRoomListLoading).toBe(false);
    // A chat opened now is complete: no skeleton in it, its history may load.
    expect(store.initialSyncStatus).toBe("degraded");
    expect(store.firstSyncProgress?.phase).toBe("waiting");

    await pass(200_000);
    await firstSyncLands();
    expect(store.sortedRooms).toHaveLength(ROOMS);
    expect(store.initialSyncStatus).toBe("ready");
    expect(store.firstSyncProgress).toBeNull();
  });

  it("is there before the SDK goes on with the next answer, and is built once", async () => {
    const members = vi.spyOn(kit, "getRoomMembers");
    signIn();
    sdkRooms = makeRooms(ROOMS);
    store.refreshRooms("PREPARED"); // the next line of the SDK takes the messages that waited on the server
    expect(store.roomsInitialized).toBe(true);
    await pass(1_000);
    expect(store.sortedRooms).toHaveLength(ROOMS);
    expect(members).toHaveBeenCalledTimes(ROOMS);
  });

  it("stores only what is new, not thousands of old invitations at every start", async () => {
    const invitation = (id: string, date: number) => ({
      ...makeRooms(1)[0], roomId: id, name: "Invitation", selfMembership: "invite",
      currentState: { getStateEvents: () => [], getMember: () => ({ event: { origin_server_ts: date } }) },
    });
    const stored = (id: string, date: number) => ({ id, name: "Invitation", membership: "invite", members: [ME], unreadCount: 0, updatedAt: date, lastMessageTimestamp: date });
    const bulkSyncRooms = vi.fn(async (_rows: Array<{ id: string; lastMessageTimestamp?: number }>) => {});
    sdkRooms = [invitation("!old:s", 1_000), invitation("!ahead:s", 1_000), invitation("!again:s", 3_000), invitation("!new:s", 2_000)] as never;
    signIn();
    store.setChatDbKit({
      rooms: { getAllRooms: async () => [stored("!old:s", 1_000), stored("!ahead:s", 5_000), stored("!again:s", 1_000)], observeRoomChanges: () => () => {}, bulkSyncRooms },
      eventWriter: { enableBatching: vi.fn(), getClearedAtTs: () => undefined },
      messages: {},
    } as never);
    await pass(100);
    store.refreshRooms("PREPARED");
    await pass(1_000);
    const written = bulkSyncRooms.mock.calls.flatMap(([rows]) => rows);
    expect(written.map((r) => [r.id, r.lastMessageTimestamp])).toEqual([["!again:s", 3_000], ["!new:s", 2_000]]);
  });

  it("keeps the stored unread counts until the SDK has the whole account", async () => {
    const setUnreadCount = vi.fn(async () => {});
    sdkRooms = [{ ...makeRooms(1)[0], roomId: "!own:s", getUnreadNotificationCount: () => 2 }] as never;
    allRooms = false;
    signIn();
    store.setChatDbKit({
      rooms: {
        getAllRooms: async () => [{ id: "!own:s", name: "Room", membership: "join", members: [], unreadCount: 0, updatedAt: 1, lastMessageTimestamp: 1 }],
        observeRoomChanges: () => () => {}, bulkSyncRooms: vi.fn(async () => {}), setUnreadCount,
      },
      eventWriter: { enableBatching: vi.fn(), getClearedAtTs: () => undefined },
      messages: {},
    } as never);
    await pass(1_000);
    expect(store.dexieRoomMap.get("!own:s")?.unreadCount).toBe(0);
    expect(setUnreadCount).not.toHaveBeenCalled();
  });

  describe("a chat with 3 unread messages, which the SDK counts until the next answer of the server", () => {
    let receiptAt: string;
    const events = ["$older", "$last"].map((id, i) => ({ getId: () => id, getTs: () => 1 + i, getContent: () => ({}) }));
    const room = {
      ...makeRooms(1)[0], getUnreadNotificationCount: () => 3, getLiveTimeline: () => ({ getEvents: () => events }),
      hasUserReadEvent: (_user: string, id: string) => id === "$older" || id === receiptAt,
    };
    /** Every count the list has had. */
    const countsAfterStart = async () => {
      const counts: number[] = [];
      const stop = watch(() => store.rooms[0]?.unreadCount, (count) => { counts.push(count); }, { flush: "sync" });
      sdkRooms = [room] as never;
      store.refreshRooms("PREPARED");
      await pass(5_000);
      stop();
      expect(store.dexieRoomMap.get(room.roomId)?.unreadCount).toBe(counts[counts.length - 1]);
      return counts;
    };
    beforeEach(async () => {
      receiptAt = "$older";
      sendReadReceipt.mockImplementation(async (event) => { receiptAt = event.getId(); return true; });
      signIn();
      store.setChatDbKit({
        rooms: {
          getAllRooms: async () => [{ id: room.roomId, name: "Room 0", membership: "join", members: [], unreadCount: 0, updatedAt: 2, lastMessageTimestamp: 2 }],
          observeRoomChanges: () => () => {}, bulkSyncRooms: vi.fn(async () => {}), setUnreadCount: vi.fn(async () => {}),
          markAsRead: vi.fn(async () => true),
        },
        eventWriter: { enableBatching: vi.fn(), getClearedAtTs: () => undefined },
        messages: {},
      } as never);
      await pass(100);
    });

    it("has none left when it was read to its end here", async () => {
      receiptAt = "$last";
      expect(await countsAfterStart()).toEqual([0]);
    });

    it("keeps them when it was read in part", async () => {
      expect(await countsAfterStart()).toEqual([3]);
    });

    it("has none left when it was read before the SDK knew it", async () => {
      await store.advanceInboundWatermark(room.roomId, 2);
      await pass(200);
      expect(sendReadReceipt).not.toHaveBeenCalled();
      expect(await countsAfterStart()).toEqual([0]);
    });

    it("has none left when more was read than the SDK knew before the server answered", async () => {
      sdkState = "PREPARED";
      await countsAfterStart();
      await store.advanceInboundWatermark(room.roomId, 3); // a message the chat asked for itself
      await pass(5_000);
      expect(receiptAt).toBe("$last");

      events.push({ getId: () => "$new", getTs: () => 3, getContent: () => ({}) });
      sdkState = "SYNCING";
      store.markRoomChanged(room.roomId);
      store.refreshRooms("SYNCING");
      await pass(200);
      events.pop();
      expect(receiptAt).toBe("$new");
      expect(store.rooms[0].unreadCount).toBe(0);
    });

    it("has none left when the receipt for its end had to wait after the one before", async () => {
      await countsAfterStart();
      for (const readUpTo of [1, 2]) {
        await store.advanceInboundWatermark(room.roomId, readUpTo);
        await pass(200);
      }
      expect(receiptAt).toBe("$older");
      store.markRoomChanged(room.roomId);
      store.refreshRooms("SYNCING");
      await pass(200);
      expect(store.rooms[0].unreadCount).toBe(0);
    });
  });

  it("is rebuilt once when the app is back after hours: with the connection, not before it", async () => {
    signIn();
    await firstSyncLands();
    const members = vi.spyOn(kit, "getRoomMembers");
    store.refreshRooms("PREPARED"); // still due when the connection is lost
    store.setSyncState("RECONNECTING");
    vi.setSystemTime(Date.now() + 3_600_000);
    store.refreshRooms(); // on the screen again
    await pass(1_000);
    expect(members).not.toHaveBeenCalled();
    store.refreshRooms("SYNCING"); // the server has answered: as in stores.ts
    store.refreshRooms("PREPARED");
    await pass(1_000);
    store.refreshRooms("SYNCING");
    await pass(1_000);
    expect(members).toHaveBeenCalledTimes(ROOMS);
  });

  it("is rebuilt every quarter of an hour while there is a connection, and at once when asked to", async () => {
    signIn();
    await firstSyncLands();
    const members = vi.spyOn(kit, "getRoomMembers");
    vi.setSystemTime(Date.now() + 16 * 60_000);
    store.refreshRooms("SYNCING");
    await pass(1_000);
    expect(members).toHaveBeenCalledTimes(ROOMS);
    store.setSyncState("ERROR");
    store.refreshRoomsNow(); // a chat was joined
    await pass(1_000);
    expect(members).toHaveBeenCalledTimes(2 * ROOMS);
  });

  it("is empty at once for an account without chats", async () => {
    signIn();
    store.refreshRooms("PREPARED");
    store.refreshRooms("SYNCING");
    await pass(200);
    expect(store.isRoomListAuthoritativeEmpty).toBe(true);
    expect(store.isRoomListLoading).toBe(false);
  });

  it("is built for the next account too, minutes after the one before it", async () => {
    signIn();
    await firstSyncLands();
    await pass(120_000);
    store.cleanup(); // sign-out or account switch
    sdkRooms = [];

    signIn();
    await pass(340_000);
    await firstSyncLands();
    expect(store.sortedRooms).toHaveLength(ROOMS);
  });

  it("a chat opened during the first sync does not end it", async () => {
    signIn();
    await pass(60_000);
    store.setFirstSyncProgress({ phase: "waiting", bytes: 0 });
    sdkRooms = makeRooms(1);
    store.refreshRooms();
    await pass(200);
    expect(store.initialSyncStatus).not.toBe("ready");
    expect(store.firstSyncProgress?.phase).toBe("waiting");
    await firstSyncLands();
    expect(store.initialSyncStatus).toBe("ready");
    expect(store.sortedRooms).toHaveLength(ROOMS);
  });

  it("the steps of a later first sync stay in the background, unless it needs the user", async () => {
    signIn();
    await firstSyncLands();
    store.setFirstSyncProgress({ phase: "waiting", bytes: 0 });
    expect(store.firstSyncProgress).toBeNull();
    store.setFirstSyncProgress({ phase: "failed", bytes: 0 });
    expect(store.firstSyncProgress?.phase).toBe("failed");
    store.retryFirstSync();
    expect(retryFirstSync).toHaveBeenCalledTimes(1);
    store.setFirstSyncProgress({ phase: "preparing", bytes: 0 });
    expect(store.firstSyncProgress).toBeNull();
  });
});
