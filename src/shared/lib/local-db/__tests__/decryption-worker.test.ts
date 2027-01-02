import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Dexie from "dexie";
import "fake-indexeddb/auto";
import { DecryptionWorker, MAX_SIV_FAILURES } from "../decryption-worker";
import type { DecryptionJob } from "../schema";

// Minimal in-memory Dexie for tests
class TestDb extends Dexie {
  decryptionQueue!: Dexie.Table<DecryptionJob>;
  messages!: Dexie.Table<any>;
  rooms!: Dexie.Table<any>;

  constructor(name = "test-decrypt") {
    super(name, { indexedDB, IDBKeyRange });
    this.version(1).stores({
      decryptionQueue: "++id, eventId, roomId, status, [status+nextAttemptAt]",
      messages: "++localId, eventId, [roomId+timestamp], [roomId+decryptionStatus+timestamp]",
      rooms: "id",
    });
  }
}

function makeWorker(
  db: TestDb,
  decryptFn: (raw: unknown) => Promise<{ body: string }> = async () => ({ body: "decrypted" }),
) {
  const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent: decryptFn });
  const worker = new DecryptionWorker(db as any, getRoomCrypto);
  return { worker, getRoomCrypto };
}

/** Worker wired with a minimal RoomRepository backed by the test rooms table —
 *  enough to exercise updateRoomPreviewIfLatest / preview writes. */
function makeWorkerWithRoomRepo(
  db: TestDb,
  decryptFn: (raw: unknown) => Promise<{ body: string }> = async () => ({ body: "decrypted" }),
) {
  const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent: decryptFn });
  const roomRepo = {
    getRoom: vi.fn(async (id: string) => db.rooms.get(id)),
    updateLastMessage: vi.fn(
      async (
        roomId: string,
        preview: string,
        timestamp: number,
        senderId: string,
        type: unknown,
        eventId: string,
      ) => {
        await db.rooms.update(roomId, {
          lastMessagePreview: preview,
          lastMessageTimestamp: timestamp,
          lastMessageSenderId: senderId,
          lastMessageType: type,
          lastMessageEventId: eventId,
        });
      },
    ),
  };
  const worker = new DecryptionWorker(db as any, getRoomCrypto, roomRepo as any);
  return { worker, getRoomCrypto, roomRepo };
}

describe("DecryptionWorker", () => {
  let db: TestDb;

  beforeEach(async () => {
    db = new TestDb(`test-decrypt-${Date.now()}-${Math.random()}`);
    await db.open();
  });

  afterEach(async () => {
    await db.delete();
  });

  it("enqueue creates a job with status 'queued'", async () => {
    const { worker } = makeWorker(db);
    await worker.enqueue("$ev1", "!room1", '{"type":"m.room.message"}');
    const jobs = await db.decryptionQueue.toArray();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("queued");
    expect(jobs[0].attempts).toBe(0);
    worker.dispose();
  });

  it("enqueue is idempotent — same eventId skipped", async () => {
    const { worker } = makeWorker(db);
    await worker.enqueue("$ev1", "!room1", '{}');
    await worker.enqueue("$ev1", "!room1", '{}');
    const jobs = await db.decryptionQueue.toArray();
    expect(jobs).toHaveLength(1);
    worker.dispose();
  });

  it("tick processes ready jobs and deletes on success", async () => {
    const { worker } = makeWorker(db);
    await db.messages.add({ eventId: "$ev1", roomId: "!room1", content: "[encrypted]", decryptionStatus: "pending" } as any);
    await worker.enqueue("$ev1", "!room1", '{"type":"m.room.message"}');
    await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
    await worker.tick();

    const jobs = await db.decryptionQueue.toArray();
    expect(jobs).toHaveLength(0);

    const msg = await db.messages.where("eventId").equals("$ev1").first();
    expect(msg?.content).toBe("decrypted");
    expect(msg?.decryptionStatus).toBe("ok");
    worker.dispose();
  });

  it("loads the keys of every job in a tick with one request, before decrypting", async () => {
    // Jobs from different rooms decrypt one by one; each would otherwise load
    // its sender's keys on its own (one getuserprofile per room).
    const hex = (a: string) => Buffer.from(a, "utf8").toString("hex");
    const order: string[] = [];
    const preloadKeys = vi.fn((addresses: string[]) => { order.push(`preload:${addresses.sort().join(",")}`); });
    const getRoomCrypto = vi.fn().mockResolvedValue({
      decryptEvent: async () => { order.push("decrypt"); return { body: "ok" }; },
    });
    const worker = new DecryptionWorker(db as any, getRoomCrypto, undefined, undefined, preloadKeys);
    const body = Buffer.from(JSON.stringify({ [hex("PMe1")]: 1, [hex("PPeer2")]: 1 })).toString("base64");
    await worker.enqueue("$a", "!room1", JSON.stringify({ sender: `@${hex("PPeer2")}:s`, content: { msgtype: "m.encrypted", body } }));
    await worker.enqueue("$b", "!room2", JSON.stringify({ sender: `@${hex("PThird3")}:s`, content: { msgtype: "m.encrypted", hash: "h", body: "ff" } }));
    await worker.enqueue("$c", "!room3", "not json");
    await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });

    await worker.tick();

    expect(preloadKeys).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe("preload:PMe1,PPeer2,PThird3");
    expect(order.filter((o) => o === "decrypt")).toHaveLength(2);
    worker.dispose();
  });

  it("failure moves job to 'waiting' with backoff", async () => {
    const failCrypto = vi.fn().mockRejectedValue(new Error("no key"));
    const { worker } = makeWorker(db, failCrypto);
    await worker.enqueue("$ev1", "!room1", '{}');
    await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
    await worker.tick();

    const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    expect(job?.status).toBe("waiting");
    expect(job?.attempts).toBe(1);
    expect(job?.nextAttemptAt).toBeGreaterThan(Date.now() - 1000);
    worker.dispose();
  });

  it("job becomes dead after MAX_ATTEMPTS (8)", async () => {
    const failCrypto = vi.fn().mockRejectedValue(new Error("no key"));
    const { worker } = makeWorker(db, failCrypto);
    await worker.enqueue("$ev1", "!room1", '{}');
    await db.decryptionQueue.toCollection().modify({ attempts: 7, nextAttemptAt: 0 });
    await worker.tick();

    const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    expect(job?.status).toBe("dead");
    expect(job?.attempts).toBe(8);
    worker.dispose();
  });

  it("retryForRoom resets dead jobs to queued with attempts=0", async () => {
    const { worker } = makeWorker(db);
    await db.decryptionQueue.add({
      eventId: "$ev1", roomId: "!room1", encryptedBody: '{}',
      status: "dead", attempts: 8, nextAttemptAt: 0, createdAt: Date.now(),
    });
    await worker.retryForRoom("!room1");

    const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(0);
    expect(job?.nextAttemptAt).toBeLessThanOrEqual(Date.now());
    worker.dispose();
  });

  it("retryAllWaiting sets nextAttemptAt=now for queued/waiting", async () => {
    const { worker } = makeWorker(db);
    const future = Date.now() + 999_999;
    await db.decryptionQueue.bulkAdd([
      { eventId: "$ev1", roomId: "!r1", encryptedBody: '{}', status: "queued", attempts: 1, nextAttemptAt: future, createdAt: Date.now() },
      { eventId: "$ev2", roomId: "!r1", encryptedBody: '{}', status: "waiting", attempts: 3, nextAttemptAt: future, createdAt: Date.now() },
      { eventId: "$ev3", roomId: "!r1", encryptedBody: '{}', status: "dead", attempts: 8, nextAttemptAt: 0, createdAt: Date.now() },
    ]);
    await worker.retryAllWaiting();

    const jobs = await db.decryptionQueue.orderBy("eventId").toArray();
    expect(jobs[0].nextAttemptAt).toBeLessThanOrEqual(Date.now());
    expect(jobs[1].nextAttemptAt).toBeLessThanOrEqual(Date.now());
    expect(jobs[2].nextAttemptAt).toBe(0);
    worker.dispose();
  });

  it("fast backoff for first 3 attempts, slow after", async () => {
    const failCrypto = vi.fn().mockRejectedValue(new Error("no key"));
    const { worker } = makeWorker(db, failCrypto);
    await worker.enqueue("$ev1", "!room1", '{}');

    await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
    const before1 = Date.now();
    await worker.tick();
    const job1 = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    const delay1 = job1!.nextAttemptAt - before1;
    expect(delay1).toBeGreaterThanOrEqual(1600);
    expect(delay1).toBeLessThanOrEqual(2400);

    await db.decryptionQueue.toCollection().modify({ attempts: 3, nextAttemptAt: 0, status: "queued" });
    const before4 = Date.now();
    await worker.tick();
    const job4 = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    const delay4 = job4!.nextAttemptAt - before4;
    expect(delay4).toBeGreaterThanOrEqual(24_000);
    expect(delay4).toBeLessThanOrEqual(36_000);

    worker.dispose();
  });

  it("getStats returns correct counts", async () => {
    const { worker } = makeWorker(db);
    await db.decryptionQueue.bulkAdd([
      { eventId: "$1", roomId: "!r", encryptedBody: '{}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
      { eventId: "$2", roomId: "!r", encryptedBody: '{}', status: "waiting", attempts: 2, nextAttemptAt: 0, createdAt: Date.now() },
      { eventId: "$3", roomId: "!r", encryptedBody: '{}', status: "dead", attempts: 8, nextAttemptAt: 0, createdAt: Date.now() - 60_000 },
    ]);
    const stats = await worker.getStats();
    expect(stats.queued).toBe(1);
    expect(stats.waiting).toBe(1);
    expect(stats.dead).toBe(1);
    expect(stats.oldestDeadAge).toBeGreaterThanOrEqual(59_000);
    worker.dispose();
  });

  // ── WEE-35: recover persisted "[encrypted]" messages (e.g. 502 key-outage) ──
  describe("recoverStuckMessages", () => {
    it("re-queues a persisted pending message that has no queue job", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1000,
        content: "[encrypted]", decryptionStatus: "pending",
        encryptedBody: '{"type":"m.room.message"}',
      } as any);

      const count = await worker.recoverStuckMessages("!room1");
      expect(count).toBe(1);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("queued");
      expect(job?.attempts).toBe(0);
      worker.dispose();
    });

    it("resets an existing dead job for a stuck message back to queued", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1000,
        content: "[encrypted]", decryptionStatus: "failed",
        encryptedBody: '{"v":1}',
      } as any);
      await db.decryptionQueue.add({
        eventId: "$ev1", roomId: "!room1", encryptedBody: '{"stale":true}',
        status: "dead", attempts: 8, nextAttemptAt: 0, createdAt: Date.now(),
      });

      const count = await worker.recoverStuckMessages("!room1");
      expect(count).toBe(1);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("queued");
      expect(job?.attempts).toBe(0);
      // Ciphertext refreshed from the authoritative message row.
      expect(job?.encryptedBody).toBe('{"v":1}');
      worker.dispose();
    });

    it("ignores messages without ciphertext or already decrypted", async () => {
      const { worker } = makeWorker(db);
      await db.messages.bulkAdd([
        { eventId: "$noBody", roomId: "!room1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$ok", roomId: "!room1", timestamp: 2, content: "hi", decryptionStatus: "ok", encryptedBody: '{}' },
      ] as any);

      const count = await worker.recoverStuckMessages("!room1");
      expect(count).toBe(0);
      expect(await db.decryptionQueue.count()).toBe(0);
      worker.dispose();
    });

    it("does not disturb a job that is currently processing", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1,
        content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}',
      } as any);
      await db.decryptionQueue.add({
        eventId: "$ev1", roomId: "!room1", encryptedBody: '{}',
        status: "processing", attempts: 1, nextAttemptAt: 0, createdAt: Date.now(),
      });

      const count = await worker.recoverStuckMessages("!room1");
      expect(count).toBe(0);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("processing");
      worker.dispose();
    });

    it("recovered message gets decrypted on the next tick", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1,
        content: "[encrypted]", decryptionStatus: "pending",
        encryptedBody: '{"type":"m.room.message"}',
      } as any);

      await worker.recoverStuckMessages("!room1");
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();

      const msg = await db.messages.where("eventId").equals("$ev1").first();
      expect(msg?.content).toBe("decrypted");
      expect(msg?.decryptionStatus).toBe("ok");
      worker.dispose();
    });
  });

  describe("decryptMessageNow", () => {
    it("decrypts a single message immediately and writes the plaintext back", async () => {
      const { worker } = makeWorker(db, async () => ({ body: "hello" }));
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1,
        content: "[encrypted]", decryptionStatus: "pending",
        encryptedBody: '{"type":"m.room.message"}',
      } as any);

      const ok = await worker.decryptMessageNow("$ev1");
      expect(ok).toBe(true);
      const msg = await db.messages.where("eventId").equals("$ev1").first();
      expect(msg?.content).toBe("hello");
      expect(msg?.decryptionStatus).toBe("ok");
      expect(msg?.encryptedBody).toBeUndefined();
      worker.dispose();
    });

    it("returns false when there is no ciphertext to decrypt", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1,
        content: "[encrypted]", decryptionStatus: "pending",
      } as any);
      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      worker.dispose();
    });

    it("returns false (leaves row intact) when decryption fails", async () => {
      const { worker } = makeWorker(db, async () => { throw new Error("no key"); });
      await db.messages.add({
        eventId: "$ev1", roomId: "!room1", timestamp: 1,
        content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}',
      } as any);
      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      const msg = await db.messages.where("eventId").equals("$ev1").first();
      expect(msg?.content).toBe("[encrypted]");
      expect(msg?.decryptionStatus).toBe("pending");
      worker.dispose();
    });

    // Audit A2: rows written by the old bulk paths have no ciphertext at all.
    describe("placeholder row without stored ciphertext", () => {
      const RAW = { event_id: "$ev1", type: "m.room.message", content: { msgtype: "m.encrypted" } };

      function makeFetchingWorker(decryptFn: (raw: unknown) => Promise<{ body: string }>, serverHasEvent = true) {
        const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent: decryptFn });
        const fetchRawEvent = vi.fn(async (): Promise<Record<string, unknown> | undefined> => (serverHasEvent ? RAW : undefined));
        const worker = new DecryptionWorker(db as any, getRoomCrypto, undefined, fetchRawEvent);
        return { worker, fetchRawEvent };
      }

      async function addLegacyRow() {
        await db.messages.add({
          eventId: "$ev1", roomId: "!room1", timestamp: 1,
          content: "[encrypted]", decryptionStatus: "ok",
        } as any);
      }

      it("fetches the raw event from the server and decrypts it", async () => {
        const decrypt = vi.fn(async () => ({ body: "hello" }));
        const { worker, fetchRawEvent } = makeFetchingWorker(decrypt);
        await addLegacyRow();

        expect(await worker.decryptMessageNow("$ev1")).toBe(true);
        expect(fetchRawEvent).toHaveBeenCalledWith("!room1", "$ev1");
        expect(decrypt).toHaveBeenCalledWith(RAW);
        const msg = await db.messages.where("eventId").equals("$ev1").first();
        expect(msg?.content).toBe("hello");
        expect(msg?.decryptionStatus).toBe("ok");
        worker.dispose();
      });

      it("persists the fetched ciphertext as pending when decryption still fails", async () => {
        const { worker } = makeFetchingWorker(async () => { throw new Error("no key"); });
        await addLegacyRow();

        expect(await worker.decryptMessageNow("$ev1")).toBe(false);
        const msg = await db.messages.where("eventId").equals("$ev1").first();
        expect(msg?.encryptedBody).toBe(JSON.stringify(RAW));
        expect(msg?.decryptionStatus).toBe("pending");
        worker.dispose();
      });

      it("leaves the row untouched when the server has no such event", async () => {
        const { worker } = makeFetchingWorker(async () => ({ body: "x" }), false);
        await addLegacyRow();

        expect(await worker.decryptMessageNow("$ev1")).toBe(false);
        const msg = await db.messages.where("eventId").equals("$ev1").first();
        expect(msg?.encryptedBody).toBeUndefined();
        expect(msg?.decryptionStatus).toBe("ok");
        worker.dispose();
      });

      it("does not fetch for rows that are not placeholders", async () => {
        const { worker, fetchRawEvent } = makeFetchingWorker(async () => ({ body: "x" }));
        await db.messages.add({ eventId: "$ev1", roomId: "!room1", timestamp: 1, content: "plain" } as any);

        expect(await worker.decryptMessageNow("$ev1")).toBe(false);
        expect(fetchRawEvent).not.toHaveBeenCalled();
        worker.dispose();
      });
    });
  });

  describe("recoverLatestStuckMessages boot sweep", () => {
    it("re-queues only PENDING messages across rooms; skips failed/soft-deleted/ok", async () => {
      const { worker } = makeWorker(db);
      await db.messages.bulkAdd([
        { eventId: "$a", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$pendingR2", roomId: "!r2", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        // "failed" is terminal — boot sweep must NOT resurrect it (only room-open/keys-loaded does)
        { eventId: "$failed", roomId: "!r2", timestamp: 2, content: "[encrypted]", decryptionStatus: "failed", encryptedBody: '{}' },
        { eventId: "$deleted", roomId: "!r2", timestamp: 3, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}', softDeleted: true },
        { eventId: "$ok", roomId: "!r2", timestamp: 4, content: "ok", decryptionStatus: "ok" },
      ] as any);

      const count = await worker.recoverLatestStuckMessages();
      expect(count).toBe(2);
      const queued = await db.decryptionQueue.where("status").equals("queued").toArray();
      expect(queued.map((j) => j.eventId).sort()).toEqual(["$a", "$pendingR2"]);
      worker.dispose();
    });
  });

  // ── Latest-only sidebar preview: no more 5 -> 4 -> 3 -> 2 -> 1 flicker ──
  describe("updateRoomPreviewIfLatest (latest-only)", () => {
    it("only the room's latest event rewrites the sidebar preview", async () => {
      const { worker, roomRepo } = makeWorkerWithRoomRepo(db);
      await db.rooms.add({
        id: "!r1",
        lastMessageEventId: "$new",
        lastMessagePreview: "[encrypted]",
        lastMessageTimestamp: 5000,
      } as any);
      await db.messages.bulkAdd([
        { eventId: "$old", roomId: "!r1", timestamp: 1000, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$new", roomId: "!r1", timestamp: 5000, content: "[encrypted]", decryptionStatus: "pending" },
      ] as any);
      await db.decryptionQueue.bulkAdd([
        { eventId: "$old", roomId: "!r1", encryptedBody: '{}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 1 },
        { eventId: "$new", roomId: "!r1", encryptedBody: '{}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 2 },
      ]);

      await worker.tick();

      const room = await db.rooms.get("!r1");
      expect(room?.lastMessagePreview).toBe("decrypted");
      expect(room?.lastMessageEventId).toBe("$new");
      // Preview written exactly once — for the latest event, never for $old.
      const previewedEventIds = roomRepo.updateLastMessage.mock.calls.map((c) => c[5]);
      expect(previewedEventIds).toEqual(["$new"]);
      worker.dispose();
    });

    it("a message that comes while the last one is decrypted takes its place", async () => {
      const { worker, roomRepo } = makeWorkerWithRoomRepo(db);
      for (let round = 0; round < 30; round++) {
        await db.messages.clear();
        await db.rooms.put({ id: "!r1", lastMessageEventId: "$old", lastMessagePreview: "[encrypted]", lastMessageTimestamp: 1000 } as any);
        await db.messages.add({ eventId: "$old", roomId: "!r1", timestamp: 1000, content: "[encrypted]", encryptedBody: "{}", decryptionStatus: "pending" } as any);
        const decrypted = worker.decryptMessageNow("$old");
        for (let i = 0; i < round; i++) await new Promise((resolve) => setImmediate(resolve));
        await db.transaction("rw", [db.messages, db.rooms], async () => {
          await db.messages.add({ eventId: "$new", roomId: "!r1", timestamp: 2000, content: "new" } as any);
          await roomRepo.updateLastMessage("!r1", "new", 2000, "peer", "text", "$new");
        });
        await decrypted;
        expect((await db.rooms.get("!r1"))?.lastMessagePreview).toBe("new");
      }
      worker.dispose();
    });

    it("decrypting a non-latest backlog message never touches the preview", async () => {
      const { worker, roomRepo } = makeWorkerWithRoomRepo(db);
      await db.rooms.add({
        id: "!r1",
        lastMessageEventId: "$new",
        lastMessagePreview: "[encrypted]",
        lastMessageTimestamp: 5000,
      } as any);
      await db.messages.add({
        eventId: "$old", roomId: "!r1", timestamp: 1000,
        content: "[encrypted]", decryptionStatus: "pending",
      } as any);
      await db.decryptionQueue.add({
        eventId: "$old", roomId: "!r1", encryptedBody: '{}',
        status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 1,
      });

      await worker.tick();

      const room = await db.rooms.get("!r1");
      expect(room?.lastMessagePreview).toBe("[encrypted]");
      expect(roomRepo.updateLastMessage).not.toHaveBeenCalled();
      // The message row itself is still decrypted so it renders on scroll.
      const msg = await db.messages.where("eventId").equals("$old").first();
      expect(msg?.content).toBe("decrypted");
      worker.dispose();
    });
  });

  // ── Latest-per-room recovery replaces the whole-backlog sweep ──
  describe("recoverLatestStuckMessages", () => {
    it("boot sweep re-queues only the newest pending message per room", async () => {
      const { worker } = makeWorker(db);
      await db.messages.bulkAdd([
        { eventId: "$r1old", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$r1new", roomId: "!r1", timestamp: 3, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$r2", roomId: "!r2", timestamp: 2, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
      ] as any);

      const count = await worker.recoverLatestStuckMessages();
      expect(count).toBe(2);
      const queued = await db.decryptionQueue.where("status").equals("queued").toArray();
      expect(queued.map((j) => j.eventId).sort()).toEqual(["$r1new", "$r2"]);
      worker.dispose();
    });

    it("scoped to a room, re-queues only that room's newest stuck message (pending or failed)", async () => {
      const { worker } = makeWorker(db);
      await db.messages.bulkAdd([
        { eventId: "$old", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$new", roomId: "!r1", timestamp: 5, content: "[encrypted]", decryptionStatus: "failed", encryptedBody: '{}' },
        { eventId: "$other", roomId: "!r2", timestamp: 9, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
      ] as any);

      const count = await worker.recoverLatestStuckMessages("!r1");
      expect(count).toBe(1);
      const queued = await db.decryptionQueue.toArray();
      expect(queued.map((j) => j.eventId)).toEqual(["$new"]);
      worker.dispose();
    });

    it("takes many rooms in one read, each at its own newest message", async () => {
      const { worker } = makeWorker(db);
      await db.messages.bulkAdd([
        { eventId: "$1old", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "failed", encryptedBody: '{}' },
        { eventId: "$1new", roomId: "!r1", timestamp: 5, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$2", roomId: "!r2", timestamp: 2, content: "[encrypted]", decryptionStatus: "failed", encryptedBody: '{}' },
        { eventId: "$3", roomId: "!r3", timestamp: 3, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
      ] as any);
      const transaction = vi.spyOn(db, "transaction");
      expect(await worker.recoverLatestStuckMessages(["!r1", "!r2", "!empty"])).toBe(2);
      expect(transaction.mock.calls.filter(([mode]) => mode === "r")).toHaveLength(1);
      expect((await db.decryptionQueue.toArray()).map((j) => j.eventId).sort()).toEqual(["$1new", "$2"]);
      worker.dispose();
    });

    it("logs the previous failure reason of each re-queued message", async () => {
      const { worker } = makeWorker(db);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      await db.messages.bulkAdd([
        { eventId: "$seen", roomId: "!r1", timestamp: 5, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
        { eventId: "$fresh", roomId: "!r2", timestamp: 6, content: "[encrypted]", decryptionStatus: "pending", encryptedBody: '{}' },
      ] as any);
      await db.decryptionQueue.add({
        eventId: "$seen", roomId: "!r1", encryptedBody: '{}', status: "waiting",
        attempts: 3, nextAttemptAt: Date.now() + 60_000, createdAt: Date.now(),
        lastError: "Room crypto not available",
      });

      await worker.recoverLatestStuckMessages();

      const line = info.mock.calls.map((c) => String(c[0])).find((l) => l.includes("re-queued"));
      expect(line).toContain("$seen in !r1 (pending): Room crypto not available");
      expect(line).toContain("$fresh in !r2 (pending): no previous attempt");
      info.mockRestore();
      worker.dispose();
    });
  });

  // ── Newest-first decrypt order within a tick ──
  describe("newest-first tick ordering", () => {
    it("decrypts newest-enqueued jobs first", async () => {
      const order: string[] = [];
      const { worker } = makeWorker(db, async (raw: any) => {
        order.push(raw.id);
        return { body: "x" };
      });
      await db.messages.bulkAdd([
        { eventId: "$a", roomId: "!r", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$b", roomId: "!r", timestamp: 2, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$c", roomId: "!r", timestamp: 3, content: "[encrypted]", decryptionStatus: "pending" },
      ] as any);
      await db.decryptionQueue.bulkAdd([
        { eventId: "$a", roomId: "!r", encryptedBody: '{"id":"a"}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 10 },
        { eventId: "$b", roomId: "!r", encryptedBody: '{"id":"b"}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 20 },
        { eventId: "$c", roomId: "!r", encryptedBody: '{"id":"c"}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: 30 },
      ]);

      await worker.tick();

      expect(order).toEqual(["c", "b", "a"]);
      worker.dispose();
    });

    it("picks the newest backlog jobs for the first batch, not the oldest", async () => {
      // A catch-up backlog is enqueued oldest -> newest, so nextAttemptAt
      // ascends with message age. 25 ready jobs, BATCH_SIZE 20: the first
      // tick must take the 20 newest, leaving the 5 oldest for later.
      const decrypted: number[] = [];
      const { worker } = makeWorker(db, async (raw: any) => {
        decrypted.push(raw.n);
        return { body: "x" };
      });
      const msgs = [];
      const jobs = [];
      for (let n = 1; n <= 25; n++) {
        msgs.push({ eventId: `$m${n}`, roomId: "!r", timestamp: n, content: "[encrypted]", decryptionStatus: "pending" });
        jobs.push({ eventId: `$m${n}`, roomId: "!r", encryptedBody: JSON.stringify({ n }), status: "queued" as const, attempts: 0, nextAttemptAt: n, createdAt: n });
      }
      await db.messages.bulkAdd(msgs as any);
      await db.decryptionQueue.bulkAdd(jobs);

      await worker.tick();

      expect(decrypted).toHaveLength(20);
      expect(Math.min(...decrypted)).toBe(6);
      expect(decrypted[0]).toBe(25);
      const left = (await db.decryptionQueue.toArray()).map((j) => j.eventId).sort();
      expect(left).toEqual(["$m1", "$m2", "$m3", "$m4", "$m5"]);
      worker.dispose();
    });
  });

  // ── WEE-93: tick commits all results in a single transaction ──
  describe("batched tick commits", () => {
    it("decrypts N jobs and commits all results in one explicit transaction", async () => {
      const { worker } = makeWorker(db, async (raw: any) => ({ body: `dec-${raw.n}` }));
      await db.messages.bulkAdd([
        { eventId: "$e1", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$e2", roomId: "!r1", timestamp: 2, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$e3", roomId: "!r2", timestamp: 3, content: "[encrypted]", decryptionStatus: "pending" },
      ] as any);
      await db.decryptionQueue.bulkAdd([
        { eventId: "$e1", roomId: "!r1", encryptedBody: '{"n":1}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
        { eventId: "$e2", roomId: "!r1", encryptedBody: '{"n":2}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
        { eventId: "$e3", roomId: "!r2", encryptedBody: '{"n":3}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
      ]);

      const txSpy = vi.spyOn(db, "transaction");
      await worker.tick();

      // One pick + one commit transaction for the whole tick (not one per job)
      expect(txSpy).toHaveBeenCalledTimes(2);
      expect(await db.decryptionQueue.count()).toBe(0);
      const m1 = await db.messages.where("eventId").equals("$e1").first();
      const m2 = await db.messages.where("eventId").equals("$e2").first();
      const m3 = await db.messages.where("eventId").equals("$e3").first();
      expect(m1?.content).toBe("dec-1");
      expect(m2?.content).toBe("dec-2");
      expect(m3?.content).toBe("dec-3");
      expect(m1?.decryptionStatus).toBe("ok");
      worker.dispose();
    });

    it("mixed batch: failures back off while successes commit", async () => {
      const decryptFn = vi.fn().mockImplementation(async (raw: any) => {
        if (raw.fail) throw new Error("no key");
        return { body: "plain" };
      });
      const { worker } = makeWorker(db, decryptFn);
      await db.messages.bulkAdd([
        { eventId: "$ok", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending" },
        { eventId: "$bad", roomId: "!r1", timestamp: 2, content: "[encrypted]", decryptionStatus: "pending" },
      ] as any);
      await db.decryptionQueue.bulkAdd([
        { eventId: "$ok", roomId: "!r1", encryptedBody: '{}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
        { eventId: "$bad", roomId: "!r1", encryptedBody: '{"fail":true}', status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
      ]);

      await worker.tick();

      const okMsg = await db.messages.where("eventId").equals("$ok").first();
      expect(okMsg?.content).toBe("plain");
      expect(await db.decryptionQueue.where("eventId").equals("$ok").count()).toBe(0);

      const badJob = await db.decryptionQueue.where("eventId").equals("$bad").first();
      expect(badJob?.status).toBe("waiting");
      expect(badJob?.attempts).toBe(1);
      const badMsg = await db.messages.where("eventId").equals("$bad").first();
      expect(badMsg?.content).toBe("[encrypted]");
      worker.dispose();
    });

    it("tick with no ready jobs performs no commit transaction", async () => {
      const { worker } = makeWorker(db);
      const txSpy = vi.spyOn(db, "transaction");
      await worker.tick();
      // Only the pick transaction runs; no commit transaction
      expect(txSpy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(await db.decryptionQueue.count()).toBe(0);
      worker.dispose();
    });

    it("does NOT delete the job when the message row is not persisted yet", async () => {
      // Message still sitting in the EventWriter write buffer → decrypt
      // succeeds but there is no row to write to. The job must back off,
      // not be deleted (deleting would strand the message as [encrypted]).
      const { worker } = makeWorker(db, async () => ({ body: "plain" }));
      await db.decryptionQueue.add({
        eventId: "$notYet", roomId: "!r1", encryptedBody: '{}',
        status: "queued", attempts: 0, nextAttemptAt: 0, createdAt: Date.now(),
      });

      await worker.tick();

      const job = await db.decryptionQueue.where("eventId").equals("$notYet").first();
      expect(job).toBeTruthy();
      expect(job?.status).toBe("waiting");
      expect(job?.attempts).toBe(1);
      worker.dispose();
    });
  });

  // ── WEE-93: jobs stranded in "processing" by a crashed session ──
  describe("recoverOrphanedProcessing", () => {
    it("re-queues processing jobs left over from a dead session", async () => {
      const { worker } = makeWorker(db);
      await db.decryptionQueue.bulkAdd([
        { eventId: "$p1", roomId: "!r1", encryptedBody: '{}', status: "processing", attempts: 2, nextAttemptAt: 0, createdAt: Date.now() },
        { eventId: "$p2", roomId: "!r1", encryptedBody: '{}', status: "processing", attempts: 0, nextAttemptAt: 0, createdAt: Date.now() },
        { eventId: "$q1", roomId: "!r1", encryptedBody: '{}', status: "waiting", attempts: 1, nextAttemptAt: 99, createdAt: Date.now() },
      ]);

      const count = await worker.recoverOrphanedProcessing();
      expect(count).toBe(2);

      const jobs = await db.decryptionQueue.orderBy("eventId").toArray();
      const p1 = jobs.find(j => j.eventId === "$p1");
      const p2 = jobs.find(j => j.eventId === "$p2");
      const q1 = jobs.find(j => j.eventId === "$q1");
      expect(p1?.status).toBe("queued");
      expect(p2?.status).toBe("queued");
      expect(q1?.status).toBe("waiting"); // untouched
      worker.dispose();
    });

    it("recovered jobs get decrypted on the next tick", async () => {
      const { worker } = makeWorker(db);
      await db.messages.add({ eventId: "$p1", roomId: "!r1", timestamp: 1, content: "[encrypted]", decryptionStatus: "pending" } as any);
      await db.decryptionQueue.add({
        eventId: "$p1", roomId: "!r1", encryptedBody: '{"type":"m.room.message"}',
        status: "processing", attempts: 0, nextAttemptAt: 0, createdAt: Date.now(),
      });

      await worker.recoverOrphanedProcessing();
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();

      const msg = await db.messages.where("eventId").equals("$p1").first();
      expect(msg?.content).toBe("decrypted");
      expect(await db.decryptionQueue.count()).toBe(0);
      worker.dispose();
    });
  });

  it("full flow: enqueue → fail → retryForRoom → succeed", async () => {
    let shouldFail = true;
    const conditionalCrypto = vi.fn().mockImplementation(async () => {
      if (shouldFail) throw new Error("no key yet");
      return { body: "hello world" };
    });
    const { worker } = makeWorker(db, conditionalCrypto);

    await db.messages.add({ eventId: "$ev1", roomId: "!room1", content: "[encrypted]", decryptionStatus: "pending" } as any);
    await worker.enqueue("$ev1", "!room1", '{"type":"m.room.message"}');
    await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
    await worker.tick();

    let job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    expect(job?.status).toBe("waiting");

    shouldFail = false;
    await worker.retryForRoom("!room1");

    job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
    expect(job?.status).toBe("queued");
    expect(job?.attempts).toBe(0);

    await worker.tick();

    const jobs = await db.decryptionQueue.toArray();
    expect(jobs).toHaveLength(0);

    const msg = await db.messages.where("eventId").equals("$ev1").first();
    expect(msg?.content).toBe("hello world");
    expect(msg?.decryptionStatus).toBe("ok");

    worker.dispose();
  });

  // ── emptykey: never encrypted for us — final once keys have loaded ──
  describe("emptykey is permanent", () => {
    const emptyKey = () => Promise.reject(new Error("emptykey"));

    function makeEmptyKeyWorker(keysState: string) {
      const decryptEvent = vi.fn(emptyKey);
      const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent, getKeysLoadState: () => keysState });
      const worker = new DecryptionWorker(db as any, getRoomCrypto);
      return { worker, decryptEvent };
    }

    const addStuckMessage = () =>
      db.messages.add({
        eventId: "$ev1", roomId: "!r1", timestamp: 1, content: "[encrypted]",
        decryptionStatus: "pending", encryptedBody: "{}",
      } as any);

    it("kills the job on the first attempt when keys are loaded", async () => {
      const { worker } = makeEmptyKeyWorker("loaded");
      await addStuckMessage();
      await worker.enqueue("$ev1", "!r1", "{}");
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();

      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      expect(job?.lastError).toBe("emptykey");
      const msg = await db.messages.where("eventId").equals("$ev1").first();
      expect(msg?.decryptionStatus).toBe("failed");
      worker.dispose();
    });

    it("backs off normally while keys are not loaded yet", async () => {
      const { worker } = makeEmptyKeyWorker("failed");
      await worker.enqueue("$ev1", "!r1", "{}");
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();

      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("waiting");
      worker.dispose();
    });

    it("recovery paths and key arrival never resurrect the job", async () => {
      const { worker } = makeEmptyKeyWorker("loaded");
      await addStuckMessage();
      await db.decryptionQueue.add({
        eventId: "$ev1", roomId: "!r1", encryptedBody: "{}", status: "dead",
        attempts: 1, nextAttemptAt: 0, createdAt: Date.now(), lastError: "emptykey",
      });

      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(0);
      expect(await worker.recoverStuckMessages("!r1")).toBe(0);
      expect(await worker.recoverLatestStuckMessages()).toBe(0);
      await worker.retryForRoom("!r1");

      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      worker.dispose();
    });

    it("decryptMessageNow marks it undecryptable and stops trying", async () => {
      const { worker, decryptEvent } = makeEmptyKeyWorker("loaded");
      await addStuckMessage();

      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      expect(job?.lastError).toBe("emptykey");

      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      expect(decryptEvent).toHaveBeenCalledTimes(1);
      worker.dispose();
    });
  });

  // ── emptyforme: ciphertext has no slot for us — always final ──
  describe("emptyforme is permanent", () => {
    const emptyForMe = () => Promise.reject(new Error("emptyforme"));

    function makeEmptyForMeWorker(keysState = "loading") {
      const decryptEvent = vi.fn(emptyForMe);
      const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent, getKeysLoadState: () => keysState });
      const worker = new DecryptionWorker(db as any, getRoomCrypto);
      return { worker, decryptEvent };
    }

    const addStuckMessage = () =>
      db.messages.add({
        eventId: "$ev1", roomId: "!r1", timestamp: 1, content: "[encrypted]",
        decryptionStatus: "pending", encryptedBody: "{}",
      } as any);

    it("kills the job on the first attempt even when keys are not loaded", async () => {
      const { worker } = makeEmptyForMeWorker("loading");
      await addStuckMessage();
      await worker.enqueue("$ev1", "!r1", "{}");
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();

      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      expect(job?.lastError).toBe("emptyforme");
      const msg = await db.messages.where("eventId").equals("$ev1").first();
      expect(msg?.decryptionStatus).toBe("failed");
      worker.dispose();
    });

    it("recovery paths never resurrect a dead emptyforme job", async () => {
      const { worker } = makeEmptyForMeWorker();
      await addStuckMessage();
      await db.decryptionQueue.add({
        eventId: "$ev1", roomId: "!r1", encryptedBody: "{}", status: "dead",
        attempts: 1, nextAttemptAt: 0, createdAt: Date.now(), lastError: "emptyforme",
      });

      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(0);
      expect(await worker.recoverStuckMessages("!r1")).toBe(0);
      expect(await worker.recoverLatestStuckMessages()).toBe(0);
      await worker.retryForRoom("!r1");

      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      worker.dispose();
    });

    it("seals a legacy waiting emptyforme job instead of re-queuing it", async () => {
      const { worker } = makeEmptyForMeWorker();
      await addStuckMessage();
      await db.decryptionQueue.add({
        eventId: "$ev1", roomId: "!r1", encryptedBody: "{}", status: "waiting",
        attempts: 3, nextAttemptAt: Date.now() + 60_000, createdAt: Date.now(),
        lastError: "emptyforme",
      });

      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(0);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      expect(job?.lastError).toBe("emptyforme");
      worker.dispose();
    });

    it("decryptMessageNow marks it undecryptable and stops trying", async () => {
      const { worker, decryptEvent } = makeEmptyForMeWorker();
      await addStuckMessage();

      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      const job = await db.decryptionQueue.where("eventId").equals("$ev1").first();
      expect(job?.status).toBe("dead");
      expect(job?.lastError).toBe("emptyforme");

      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      expect(decryptEvent).toHaveBeenCalledTimes(1);
      worker.dispose();
    });
  });

  // ── AES-SIV verification failure: at most MAX_SIV_FAILURES attempts in total ──
  describe("AES-SIV verification failure budget", () => {
    const SIV_ERROR = "AES-SIV: ciphertext verification failure!";

    function makeSivWorker() {
      const decryptEvent = vi.fn(() => Promise.reject(new Error(SIV_ERROR)));
      const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent, getKeysLoadState: () => "loaded" });
      const worker = new DecryptionWorker(db as any, getRoomCrypto);
      return { worker, decryptEvent };
    }

    const addStuckMessage = () =>
      db.messages.add({
        eventId: "$ev1", roomId: "!r1", timestamp: 1, content: "[encrypted]",
        decryptionStatus: "pending", encryptedBody: "{}",
      } as any);

    const jobOf = () => db.decryptionQueue.where("eventId").equals("$ev1").first();

    async function tickDue(worker: DecryptionWorker) {
      await db.decryptionQueue.toCollection().modify({ nextAttemptAt: 0 });
      await worker.tick();
    }

    it("re-queueing does not reset the budget: the job dies after 5 failures in total", async () => {
      const { worker, decryptEvent } = makeSivWorker();
      await addStuckMessage();

      // Each round: recovery re-queues (resets `attempts`), one attempt fails.
      for (let i = 0; i < MAX_SIV_FAILURES; i++) {
        expect(await worker.recoverLatestStuckMessages("!r1")).toBe(1);
        await tickDue(worker);
      }

      const job = await jobOf();
      expect(job?.status).toBe("dead");
      expect(job?.sivFailures).toBe(MAX_SIV_FAILURES);
      expect((await db.messages.where("eventId").equals("$ev1").first())?.decryptionStatus).toBe("failed");

      // No path brings it back.
      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(0);
      expect(await worker.recoverStuckMessages("!r1")).toBe(0);
      await worker.retryForRoom("!r1");
      expect((await jobOf())?.status).toBe("dead");
      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      expect(decryptEvent).toHaveBeenCalledTimes(MAX_SIV_FAILURES);
      worker.dispose();
    });

    it("decryptMessageNow attempts count against the same budget", async () => {
      const { worker, decryptEvent } = makeSivWorker();
      await addStuckMessage();

      for (let i = 0; i < MAX_SIV_FAILURES; i++) {
        expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      }
      const job = await jobOf();
      expect(job?.status).toBe("dead");
      expect(job?.sivFailures).toBe(MAX_SIV_FAILURES);

      expect(await worker.decryptMessageNow("$ev1")).toBe(false);
      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(0);
      expect(decryptEvent).toHaveBeenCalledTimes(MAX_SIV_FAILURES);
      worker.dispose();
    });

    it("other errors keep the regular retry policy and are not capped by the SIV budget", async () => {
      const decryptEvent = vi.fn(() => Promise.reject(new Error("network down")));
      const getRoomCrypto = vi.fn().mockResolvedValue({ decryptEvent });
      const worker = new DecryptionWorker(db as any, getRoomCrypto);
      await addStuckMessage();

      for (let i = 0; i < MAX_SIV_FAILURES + 1; i++) {
        await worker.recoverLatestStuckMessages("!r1");
        await tickDue(worker);
      }
      const job = await jobOf();
      expect(job?.status).toBe("waiting");
      expect(job?.sivFailures ?? 0).toBe(0);
      expect(await worker.recoverLatestStuckMessages("!r1")).toBe(1);
      worker.dispose();
    });
  });
});
