import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Dexie from "dexie";
import "fake-indexeddb/auto";
import { RoomRepository, needsSystemPreviewRepair, roomSyncChanges, type RoomSyncUpdate } from "./room-repository";
import type { LocalRoom } from "./schema";
import { MessageType } from "@/entities/chat/model/types";

// ── Minimal in-memory Dexie database for tests ──────────────────────
class TestDb extends Dexie {
  rooms!: import("dexie").Table<LocalRoom, string>;
  constructor() {
    super("test-room-repo", { indexedDB, IDBKeyRange });
    this.version(1).stores({
      rooms: "id, membership, updatedAt, isDeleted",
    });
  }
}

// ── Helper to create test rooms ─────────────────────────────────────
function makeLocalRoom(overrides: Partial<LocalRoom> = {}): LocalRoom {
  return {
    id: overrides.id ?? `!room_${Math.random().toString(36).slice(2)}:s`,
    name: "Test Room",
    isGroup: false,
    members: ["user1"],
    membership: "join",
    unreadCount: 0,
    updatedAt: Date.now(),
    hasMoreHistory: true,
    lastReadInboundTs: 0,
    lastReadOutboundTs: 0,
    isDeleted: false,
    deletedAt: null,
    deleteReason: null,
    syncedAt: Date.now(),
    ...overrides,
  } as LocalRoom;
}

// ── Tests ────────────────────────────────────────────────────────────
describe("RoomRepository", () => {
  let db: TestDb;
  let repo: RoomRepository;

  beforeEach(() => {
    db = new TestDb();
    // Cast to ChatDatabase — the test DB implements the subset we need
    repo = new RoomRepository(db as any);
  });

  afterEach(async () => {
    await db.delete();
  });

  // ── patchRoom ───────────────────────────────────────────────────

  describe("changes of single rows", () => {
    const A = "!a:s";
    const B = "!b:s";
    /** Something long that has the table, like the refresh of the list after a start. */
    const holdTable = () => {
      const rows = db.backendDB().transaction("rooms", "readwrite").objectStore("rooms");
      let held = true;
      const goOn = () => { if (held) rows.get(A).onsuccess = goOn; };
      goOn();
      return () => { held = false; };
    };

    beforeEach(() => db.rooms.bulkPut([makeLocalRoom({ id: A }), makeLocalRoom({ id: B, lastReadOutboundTs: 900 })]));

    it("of a whole catch-up share the transaction that waits for its turn", async () => {
      const release = holdTable();
      const transaction = vi.spyOn(db, "transaction");
      const changes: Array<Promise<unknown>> = [];
      for (let i = 1; i <= 50; i++) {
        for (const id of [A, B, "!unknown:s"]) changes.push(repo.setUnreadCount(id, i), repo.updateOutboundWatermark(id, i));
        await new Promise((r) => setTimeout(r, 0));
      }
      changes.push(repo.updateOutboundWatermark(A, 7)); // an older one that comes late
      release();
      await Promise.all(changes);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(await repo.getRoom(A)).toMatchObject({ unreadCount: 50, lastReadOutboundTs: 50 });
      expect(await repo.getRoom(B)).toMatchObject({ unreadCount: 50, lastReadOutboundTs: 900 });
    });

    it("stay in order with the refresh of the list between them", async () => {
      const release = holdTable();
      const all = [
        repo.setUnreadCount(A, 3),
        repo.setUnreadCount(B, 3),
        repo.bulkSyncRooms([{ id: A, serverUnreadCount: 0 }, { id: B, serverUnreadCount: 0 }]), // read on another device
        repo.setUnreadCount(B, 1), // and then one more message
      ];
      release();
      await Promise.all(all);
      expect((await repo.getRoom(A))!.unreadCount).toBe(0);
      expect((await repo.getRoom(B))!.unreadCount).toBe(1);
    });

    it("see the row as the change before them left it", async () => {
      const release = holdTable();
      const read = Promise.all([repo.markAsRead(A, 5), repo.markAsRead(A, 4), repo.markAsRead("!unknown:s", 4)]);
      const holes = Promise.all([repo.setGap(A, "t1", { beforeTs: 50 }), repo.setGap(A, "t2", { beforeTs: 80 }), repo.setGap(B, "t3"), repo.setGap(B, null)]);
      release();
      expect(await read).toEqual([true, false, false]);
      await holes;
      expect(await repo.getRoom(A)).toMatchObject({ lastReadInboundTs: 5, unreadCount: 0, gapToken: "t2", gapBeforeTs: 50 });
      expect((await repo.getRoom(B))!.gapToken).toBeNull();
    });

    it("inside a transaction are a part of it", async () => {
      await expect(db.transaction("rw", db.rooms, async () => {
        await repo.setUnreadCount(A, 7);
        throw new Error("undo");
      })).rejects.toThrow("undo");
      expect((await repo.getRoom(A))!.unreadCount).toBe(0);
    });

    it("report a failed transaction, and the next ones are stored", async () => {
      vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("disk full"));
      await expect(repo.setUnreadCount(A, 5)).rejects.toThrow("disk full");
      await repo.setUnreadCount(A, 6);
      expect((await repo.getRoom(A))!.unreadCount).toBe(6);
    });
  });

  // ── bulkSyncRooms ───────────────────────────────────────────────

  describe("bulkSyncRooms", () => {
    it("inserts new rooms in a single transaction", async () => {
      await repo.bulkSyncRooms([
        { id: "!a:s", name: "Room A", membership: "join" },
        { id: "!b:s", name: "Room B", membership: "join" },
        { id: "!c:s", name: "Room C", membership: "join" },
      ]);

      const rooms = await repo.getAllRooms();
      expect(rooms).toHaveLength(3);
      expect(rooms.map((r) => r.id).sort()).toEqual(["!a:s", "!b:s", "!c:s"]);
    });

    it("updates existing rooms without overwriting preview fields", async () => {
      // Pre-populate with preview data
      const existing = makeLocalRoom({
        id: "!existing:s",
        name: "Old Name",
        lastMessagePreview: "Hello there!",
        lastMessageTimestamp: 3000,
        lastMessageSenderId: "sender1",
        unreadCount: 5,
        lastReadInboundTs: 2000,
        lastReadOutboundTs: 1000,
      });
      await db.rooms.put(existing);

      // Sync with metadata-only update
      await repo.bulkSyncRooms([
        { id: "!existing:s", name: "New Name", avatar: "mxc://avatar" },
      ]);

      const room = await repo.getRoom("!existing:s");
      expect(room).toBeDefined();
      // Metadata updated
      expect(room!.name).toBe("New Name");
      expect(room!.avatar).toBe("mxc://avatar");
      // Preview/unread/watermark fields preserved
      expect(room!.lastMessagePreview).toBe("Hello there!");
      expect(room!.lastMessageTimestamp).toBe(3000);
      expect(room!.lastMessageSenderId).toBe("sender1");
      expect(room!.unreadCount).toBe(5);
      expect(room!.lastReadInboundTs).toBe(2000);
      expect(room!.lastReadOutboundTs).toBe(1000);
    });

    it("revives tombstoned rooms", async () => {
      // Pre-populate tombstoned room
      const tombstoned = makeLocalRoom({
        id: "!tombstoned:s",
        name: "Dead Room",
        isDeleted: true,
        deletedAt: Date.now() - 10000,
        deleteReason: "left",
        membership: "leave",
      });
      await db.rooms.put(tombstoned);

      // Sync — should revive
      await repo.bulkSyncRooms([
        { id: "!tombstoned:s", name: "Alive Again", membership: "join" },
      ]);

      const room = await repo.getRoom("!tombstoned:s");
      expect(room).toBeDefined();
      expect(room!.isDeleted).toBe(false);
      expect(room!.deletedAt).toBeNull();
      expect(room!.deleteReason).toBeNull();
      expect(room!.name).toBe("Alive Again");
      expect(room!.membership).toBe("join");
    });

    it("monotonically advances updatedAt and lastMessageTimestamp", async () => {
      const existing = makeLocalRoom({
        id: "!mono:s",
        updatedAt: 5000,
        lastMessageTimestamp: 4000,
      });
      await db.rooms.put(existing);

      // Try to sync with older timestamps
      await repo.bulkSyncRooms([
        { id: "!mono:s", updatedAt: 3000, lastMessageTimestamp: 2000 },
      ]);

      const room = await repo.getRoom("!mono:s");
      expect(room).toBeDefined();
      // Originals preserved (newer wins)
      expect(room!.updatedAt).toBe(5000);
      expect(room!.lastMessageTimestamp).toBe(4000);

      // Now sync with newer timestamps — should advance
      await repo.bulkSyncRooms([
        { id: "!mono:s", updatedAt: 9000, lastMessageTimestamp: 8000 },
      ]);

      const updated = await repo.getRoom("!mono:s");
      expect(updated!.updatedAt).toBe(9000);
      expect(updated!.lastMessageTimestamp).toBe(8000);
    });

    it("chunked calls produce same result as single call", async () => {
      const updates = Array.from({ length: 150 }, (_, i) => ({
        id: `!r${i}:s`,
        name: `Room ${i}`,
        membership: "join" as const,
        lastMessageTimestamp: 1000 + i,
      }));

      const CHUNK = 100;
      for (let i = 0; i < updates.length; i += CHUNK) {
        await repo.bulkSyncRooms(updates.slice(i, i + CHUNK));
      }

      const rooms = await repo.getAllRooms();
      expect(rooms).toHaveLength(150);
      // getAllRooms returns UNSORTED — just verify all rooms are present
      const ids = new Set(rooms.map((r) => r.id));
      expect(ids.has("!r0:s")).toBe(true);
      expect(ids.has("!r149:s")).toBe(true);
    });

    it("chunked updates correctly patch existing rooms", async () => {
      await repo.bulkSyncRooms([
        { id: "!a:s", name: "Room A", membership: "join", lastMessageTimestamp: 1000 },
        { id: "!b:s", name: "Room B", membership: "join", lastMessageTimestamp: 2000 },
      ]);

      await repo.updateLastMessage("!a:s", "Hello!", 1000, "sender1");

      await repo.bulkSyncRooms([
        { id: "!a:s", name: "Updated A", membership: "join", lastMessageTimestamp: 1000 },
      ]);
      await repo.bulkSyncRooms([
        { id: "!b:s", name: "Updated B", membership: "join", lastMessageTimestamp: 2000 },
      ]);

      const a = await repo.getRoom("!a:s");
      expect(a!.name).toBe("Updated A");
      expect(a!.lastMessagePreview).toBe("Hello!");

      const b = await repo.getRoom("!b:s");
      expect(b!.name).toBe("Updated B");
    });

    // Regression: a room whose last event was a join/leave was stored without
    // its template, so the chat list showed the bare sender address.
    it("stores system meta and call info for a new room's system preview", async () => {
      const systemMeta = { template: "system.joined", senderAddr: "PHDrmpw1abcdefghijklmnopqrstuvwxy" };
      const callInfo = { callType: "voice" as const, missed: true, duration: 0 };
      await repo.bulkSyncRooms([
        {
          id: "!sys:s", name: "Group", membership: "join", lastMessageTimestamp: 1000,
          lastMessagePreview: "PHDrmpw1...", lastMessageType: MessageType.system,
          lastMessageEventId: "$join", lastMessageSystemMeta: systemMeta, lastMessageCallInfo: callInfo,
        },
      ]);

      const room = await repo.getRoom("!sys:s");
      expect(room!.lastMessageSystemMeta).toEqual(systemMeta);
      expect(room!.lastMessageCallInfo).toEqual(callInfo);
    });

    it("fills in system meta missing from an existing row for the same event", async () => {
      await db.rooms.put(makeLocalRoom({
        id: "!sys:s", lastMessageTimestamp: 1000, updatedAt: 1000,
        lastMessagePreview: "PHDrmpw1...", lastMessageType: MessageType.system, lastMessageEventId: "$join",
      }));
      const systemMeta = { template: "system.left", senderAddr: "PHDrmpw1abcdefghijklmnopqrstuvwxy" };

      await repo.bulkSyncRooms([
        {
          id: "!sys:s", lastMessageTimestamp: 1000, updatedAt: 1000,
          lastMessageType: MessageType.system, lastMessageEventId: "$join", lastMessageSystemMeta: systemMeta,
        },
      ]);

      expect((await repo.getRoom("!sys:s"))!.lastMessageSystemMeta).toEqual(systemMeta);
    });

    it("does not attach system meta to a different last event", async () => {
      await db.rooms.put(makeLocalRoom({
        id: "!sys:s", lastMessageTimestamp: 2000, updatedAt: 2000,
        lastMessagePreview: "PHDrmpw1...", lastMessageType: MessageType.system, lastMessageEventId: "$newer",
      }));

      await repo.bulkSyncRooms([
        {
          id: "!sys:s", lastMessageTimestamp: 1000, updatedAt: 1000,
          lastMessageType: MessageType.system, lastMessageEventId: "$older",
          lastMessageSystemMeta: { template: "system.joined", senderAddr: "PAddr" },
        },
      ]);

      expect((await repo.getRoom("!sys:s"))!.lastMessageSystemMeta).toBeUndefined();
    });
  });

  describe("roomSyncChanges", () => {
    const stored = makeLocalRoom({
      id: "!r:s", name: "Chat", avatar: "a.png", unreadCount: 2,
      updatedAt: 5_000, lastMessageTimestamp: 5_000, syncedAt: 1,
    });
    const same: RoomSyncUpdate = {
      id: "!r:s", name: "Chat", avatar: "a.png", membership: "join", topic: "", historyVisibility: null,
      updatedAt: 5_000, lastMessageTimestamp: 5_000, serverUnreadCount: 2, syncedAt: 2,
    };
    const system = { lastMessageType: MessageType.system, lastMessageEventId: "$left" };
    const cases: Array<[what: string, row: Partial<LocalRoom>, update: Partial<RoomSyncUpdate>, changes: string[]]> = [
      ["the same room", {}, {}, []],
      ["a new name", {}, { name: "New name" }, ["name"]],
      ["a new avatar", {}, { avatar: "b.png" }, ["avatar"]],
      ["an avatar the SDK does not have now", {}, { avatar: undefined }, []],
      ["an accepted invitation", { membership: "invite" }, {}, ["membership"]],
      ["a new topic", {}, { topic: "News" }, ["topic"]],
      ["a topic taken away", { topic: "News" }, {}, ["topic"]],
      ["a new history rule", {}, { historyVisibility: "world_readable" }, ["visibility"]],
      ["a new message", {}, { lastMessageTimestamp: 6_000, updatedAt: 6_000, serverUnreadCount: 3 }, ["date", "unread"]],
      ["a newer message on the phone than in the SDK", {}, { lastMessageTimestamp: 4_000, updatedAt: 4_000 }, []],
      ["the message the list shows, later by the phone's clock", { lastMessageEventId: "$a" },
        { lastMessageEventId: "$a", lastMessageTimestamp: 4_000, updatedAt: 4_000 }, ["date"]],
      ["a message whose date is not known yet", { lastMessageEventId: "$a" }, { lastMessageEventId: "$a", lastMessageTimestamp: undefined }, []],
      ["a message the user has cleared away", { clearedAtTs: 6_000 }, { lastMessageTimestamp: 6_000 }, []],
      ["read on another device", {}, { serverUnreadCount: 0 }, ["unread"]],
      ["a system line without its text", system, { ...system, lastMessageSystemMeta: { template: "system.left", senderAddr: "PA" } }, ["preview"]],
      ["a chat that was removed", { isDeleted: true }, {}, ["deleted"]],
    ];

    it.each(cases)("%s: says what is stored, and just that is", async (_what, row, update, changes) => {
      const before = { ...stored, ...row };
      await db.rooms.put(before);
      expect(roomSyncChanges(before, { ...same, ...update })).toEqual(changes);
      await repo.bulkSyncRooms([{ ...same, ...update }]);
      const after = await db.rooms.get("!r:s");
      expect(after!.syncedAt).toBe(changes.length > 0 ? 2 : 1);
      expect(roomSyncChanges(after!, { ...same, ...update })).toEqual([]);
    });
  });

  describe("needsSystemPreviewRepair", () => {
    const meta = { template: "system.left", senderAddr: "PAddr" };
    const broken = { lastMessageType: MessageType.system, lastMessageEventId: "$e" };

    it("is true for a system row without meta when the same event brings it", () => {
      expect(needsSystemPreviewRepair(broken, { lastMessageEventId: "$e", lastMessageSystemMeta: meta })).toBe(true);
    });

    it("is false for another event, a row that has meta, or a text row", () => {
      expect(needsSystemPreviewRepair(broken, { lastMessageEventId: "$x", lastMessageSystemMeta: meta })).toBe(false);
      expect(needsSystemPreviewRepair({ ...broken, lastMessageSystemMeta: meta }, { lastMessageEventId: "$e", lastMessageSystemMeta: meta })).toBe(false);
      expect(needsSystemPreviewRepair({ ...broken, lastMessageType: MessageType.text }, { lastMessageEventId: "$e", lastMessageSystemMeta: meta })).toBe(false);
    });
  });

  // ── getAllRooms (unsorted) ────────────────────────────────────────

  describe("getAllRooms", () => {
    it("returns joined and invited rooms (unsorted)", async () => {
      await db.rooms.bulkPut([
        makeLocalRoom({ id: "!old:s", lastMessageTimestamp: 1000, membership: "join" }),
        makeLocalRoom({ id: "!new:s", lastMessageTimestamp: 3000, membership: "join" }),
        makeLocalRoom({ id: "!mid:s", lastMessageTimestamp: 2000, membership: "join" }),
      ]);

      const rooms = await repo.getAllRooms();
      expect(rooms).toHaveLength(3);
      expect(rooms.map((r) => r.id).sort()).toEqual(["!mid:s", "!new:s", "!old:s"]);
    });

    it("includes invites alongside joined rooms", async () => {
      await db.rooms.bulkPut([
        makeLocalRoom({ id: "!invite:s", lastMessageTimestamp: 9999, membership: "invite" }),
        makeLocalRoom({ id: "!joined:s", lastMessageTimestamp: 100, membership: "join" }),
      ]);

      const rooms = await repo.getAllRooms();
      expect(rooms).toHaveLength(2);
      expect(rooms.map((r) => r.id).sort()).toEqual(["!invite:s", "!joined:s"]);
    });

    it("of a large account come in pages, not one by one", async () => {
      const rooms = Array.from({ length: 1_203 }, (_, i) => makeLocalRoom({
        id: `!r${i}:s`, membership: (["join", "invite", "join", "leave"] as const)[i % 4], isDeleted: i % 10 === 0,
      }));
      await db.rooms.bulkPut(rooms);
      const pages = vi.spyOn(IDBObjectStore.prototype, "getAll");
      const steps = [vi.spyOn(IDBObjectStore.prototype, "openCursor"), vi.spyOn(IDBIndex.prototype, "openCursor")];
      const expected = rooms.filter((r) => r.membership !== "leave" && !r.isDeleted).map((r) => r.id).sort();
      expect((await repo.getAllRooms()).map((r) => r.id).sort()).toEqual(expected);
      expect(pages).toHaveBeenCalledTimes(3);
      for (const step of steps) expect(step).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    });

    it("excludes tombstoned rooms", async () => {
      await db.rooms.bulkPut([
        makeLocalRoom({ id: "!alive:s", membership: "join" }),
        makeLocalRoom({ id: "!dead:s", membership: "join", isDeleted: true, deletedAt: Date.now(), deleteReason: "left" }),
      ]);

      const rooms = await repo.getAllRooms();
      expect(rooms).toHaveLength(1);
      expect(rooms[0].id).toBe("!alive:s");
    });
  });

  // ── markAsRead (boolean) ──────────────────────────────────────────

  describe("markAsRead", () => {
    it("returns true when watermark advances", async () => {
      await db.rooms.put(makeLocalRoom({ id: "!r:s", lastReadInboundTs: 500 }));
      const ok = await repo.markAsRead("!r:s", 1000);
      expect(ok).toBe(true);
    });

    it("returns false when timestamp is not newer than watermark", async () => {
      await db.rooms.put(makeLocalRoom({ id: "!r:s", lastReadInboundTs: 2000 }));
      const ok = await repo.markAsRead("!r:s", 1000);
      expect(ok).toBe(false);
    });

    it("returns false when room does not exist", async () => {
      const ok = await repo.markAsRead("!missing:s", 1000);
      expect(ok).toBe(false);
    });
  });
});
