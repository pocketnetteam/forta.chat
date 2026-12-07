import { describe, it, expect, vi, afterEach } from "vitest";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { ChatDatabase, type LocalMessage } from "../schema";
import { DecryptionWorker } from "../decryption-worker";
import { MessageType } from "@/entities/chat/model/types";

/**
 * Stage 6 of docs/plans/2026-12-03-performance-reliability.md: the stuck
 * decryption recovery reads through the v20 index
 * [roomId+decryptionStatus+timestamp] instead of filtering the whole
 * `messages` table on boot and a room's whole history on every key arrival.
 * These tests run on the real ChatDatabase schema: the v19 → v20 upgrade
 * keeps the rows, and the indexed queries pick exactly the messages the old
 * filter-based ones did.
 */

const VERSION_19_STORES = {
  rooms: "id, updatedAt, membership, isDeleted",
  messages: "++localId, eventId, clientId, [roomId+timestamp], [roomId+status], senderId",
  users: "address, updatedAt, aliasUpdatedAt",
  pendingOps: "++id, [roomId+createdAt], status, clientId, [status+nextAttemptAt]",
  syncState: "key",
  attachments: "++id, messageLocalId, status",
  decryptionQueue: "++id, eventId, roomId, status, [status+nextAttemptAt]",
  listenedMessages: "messageId",
  searchCache: "query, expiresAt",
  channels: "address, syncOrder, updatedAt",
  mediaCacheIndex: "mxc, accessedAt, roomId, category",
  mediaCacheBlobs: "mxc",
  callProviders: "++id",
  aiChats: "id, updatedAt",
  aiMessages: "++localId, id, [chatId+createdAt]",
};

type Status = LocalMessage["decryptionStatus"];

function makeMsg(roomId: string, timestamp: number, overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    eventId: `$${roomId}-${timestamp}`,
    clientId: `cli-${roomId}-${timestamp}`,
    roomId,
    senderId: "addr1",
    content: "[encrypted]",
    timestamp,
    type: MessageType.text,
    status: "synced",
    version: 1,
    softDeleted: false,
    ...overrides,
  } as LocalMessage;
}

/** The pre-v20 selection: filter every candidate row, keep the newest per room. */
function referenceLatest(rows: LocalMessage[], roomId?: string): string[] {
  const latest = new Map<string, LocalMessage>();
  for (const m of rows) {
    if (roomId && m.roomId !== roomId) continue;
    const statusOk = roomId
      ? m.decryptionStatus === "pending" || m.decryptionStatus === "failed"
      : m.decryptionStatus === "pending";
    if (!m.encryptedBody || !m.eventId || m.softDeleted || !statusOk) continue;
    const cur = latest.get(m.roomId);
    if (!cur || m.timestamp > cur.timestamp) latest.set(m.roomId, m);
  }
  return [...latest.values()].map((m) => m.eventId!).sort();
}

/** Deterministic mixed dataset: rooms with stuck, decrypted, plain and
 *  soft-deleted rows, rows without ciphertext or event id. */
function makeDataset(): LocalMessage[] {
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const statuses: Status[] = ["pending", "failed", "ok", undefined];
  const rows: LocalMessage[] = [];
  for (let r = 0; r < 12; r++) {
    const roomId = `!room${String(r).padStart(2, "0")}`;
    const count = 1 + Math.floor(rand() * 15);
    for (let i = 0; i < count; i++) {
      const status = statuses[Math.floor(rand() * statuses.length)];
      rows.push(makeMsg(roomId, 1000 + r * 100 + i, {
        decryptionStatus: status,
        encryptedBody: status && status !== "ok" && rand() > 0.15 ? "{}" : undefined,
        eventId: rand() > 0.1 ? `$${roomId}-${i}` : null,
        softDeleted: rand() > 0.85,
      }));
    }
  }
  return rows;
}

let dbs: Dexie[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dbs) await d.delete();
  dbs = [];
});

async function openChatDb(userId = `test-stuck-decrypt-${Date.now()}-${Math.random().toString(36).slice(2)}`) {
  const db = new ChatDatabase(userId);
  dbs.push(db);
  await db.open();
  return db;
}

async function queuedEventIds(db: ChatDatabase): Promise<string[]> {
  return (await db.decryptionQueue.toArray()).map((j) => j.eventId).sort();
}

function makeWorker(db: ChatDatabase) {
  vi.spyOn(console, "info").mockImplementation(() => {});
  // These tests check which messages get queued, not their decryption. A
  // tick started by the re-queue would still be running when afterEach
  // deletes the database (unhandled DatabaseClosedError).
  vi.spyOn(DecryptionWorker.prototype as unknown as { scheduleNext(): void }, "scheduleNext")
    .mockImplementation(() => {});
  return new DecryptionWorker(db, vi.fn().mockResolvedValue(null));
}

describe("v20 index [roomId+decryptionStatus+timestamp]", () => {
  it("upgrading a v19 database keeps the messages and builds the index", async () => {
    const userId = `test-v19-v20-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // ChatDatabase opens `bastyon-chat-<userId>`.
    const old = new Dexie(`bastyon-chat-${userId}`);
    old.version(19).stores(VERSION_19_STORES);
    await old.open();
    await old.table("messages").bulkAdd([
      makeMsg("!a", 1, { decryptionStatus: "pending", encryptedBody: "{}" }),
      makeMsg("!a", 2, { decryptionStatus: "ok" }),
      makeMsg("!b", 3),
    ]);
    old.close();

    const db = await openChatDb(userId);

    expect(db.verno).toBe(20);
    expect(await db.messages.count()).toBe(3);
    const stuck = await db.messages
      .where("[roomId+decryptionStatus+timestamp]")
      .between(["!a", "pending", -Infinity], ["!a", "pending", Infinity])
      .toArray();
    expect(stuck.map((m) => m.timestamp)).toEqual([1]);
  });

  it("boot sweep picks the same messages as the old full-table filter", async () => {
    const db = await openChatDb();
    const rows = makeDataset();
    await db.messages.bulkAdd(rows);
    const worker = makeWorker(db);

    await worker.recoverLatestStuckMessages();

    const expected = referenceLatest(rows);
    expect(expected.length).toBeGreaterThan(1);
    expect(await queuedEventIds(db)).toEqual(expected);
    worker.dispose();
  });

  it("room-scoped recovery picks the same message as the old history filter, for every room", async () => {
    const rows = makeDataset();
    const rooms = [...new Set(rows.map((m) => m.roomId))];
    let matched = 0;
    for (const roomId of rooms) {
      const db = await openChatDb();
      await db.messages.bulkAdd(rows);
      const worker = makeWorker(db);

      await worker.recoverLatestStuckMessages(roomId);

      const expected = referenceLatest(rows, roomId);
      if (expected.length > 0) matched++;
      expect(await queuedEventIds(db)).toEqual(expected);
      worker.dispose();
    }
    expect(matched).toBeGreaterThan(1);
  });

  it("boot sweep reaches rooms whose index keys come after a room with only decrypted rows", async () => {
    const db = await openChatDb();
    await db.messages.bulkAdd([
      makeMsg("!a", 1, { decryptionStatus: "ok" }),
      makeMsg("!a", 2, { decryptionStatus: "ok" }),
      makeMsg("!b", 3, { decryptionStatus: "failed", encryptedBody: "{}" }),
      makeMsg("!c", 4, { decryptionStatus: "pending", encryptedBody: "{}" }),
      makeMsg("!c", 5, { decryptionStatus: "pending", encryptedBody: "{}" }),
    ]);
    const worker = makeWorker(db);

    expect(await worker.recoverLatestStuckMessages()).toBe(1);
    expect(await queuedEventIds(db)).toEqual(["$!c-5"]);
    worker.dispose();
  });

  it("does not read rows through a full-table filter", async () => {
    const db = await openChatDb();
    await db.messages.bulkAdd(makeDataset());
    const worker = makeWorker(db);
    const filter = vi.spyOn(db.messages, "filter");

    await worker.recoverLatestStuckMessages();
    await worker.recoverLatestStuckMessages("!room03");

    expect(filter).not.toHaveBeenCalled();
    worker.dispose();
  });
});
