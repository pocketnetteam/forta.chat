import { describe, it, expect, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { MessageRepository } from "../message-repository";
import { ChatDatabase, type LocalMessage } from "../schema";
import { MessageType } from "@/entities/chat/model/types";

// Real ChatDatabase schema on purpose: an earlier hand-written test schema
// declared a standalone `status` index the app's schema lacks, so the
// production `where("status")` threw SchemaError while these tests passed.

function makeMsg(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    eventId: null,
    clientId: `cli_${Math.random().toString(36).slice(2)}`,
    roomId: "!room:server",
    senderId: "user1",
    content: "image.png",
    timestamp: Date.now() - 5 * 60 * 1000, // 5 min ago (older than default cutoff)
    type: MessageType.image,
    status: "pending",
    version: 1,
    softDeleted: false,
    uploadProgress: 42,
    ...overrides,
  } as LocalMessage;
}

let db: ChatDatabase;
let repo: MessageRepository;

beforeEach(async () => {
  db = new ChatDatabase(`test-recover-media-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await db.open();
  repo = new MessageRepository(db);
});

afterEach(async () => {
  await db.delete();
});

describe("MessageRepository.recoverStuckMedia", () => {
  it("repairs a false failure from a previous version without reviving cancelled sends", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      const msg = makeMsg({ type: MessageType.audio, clientId: status, status, uploadProgress: undefined });
      await db.messages.add(msg);
      await db.pendingOps.add({
        type: "send_file", roomId: msg.roomId, clientId: msg.clientId, status: "syncing",
        retries: 0, maxRetries: 5, createdAt: msg.timestamp, payload: {},
      });
    }
    expect(await repo.recoverStuckMedia()).toBe(0);
    expect(await repo.getByClientId("failed")).toMatchObject({ status: "pending", uploadProgress: 0 });
    expect((await repo.getByClientId("cancelled"))?.status).toBe("cancelled");
  });

  it("only fails orphaned media, even if a queued voice is older than the cutoff", async () => {
    for (const status of ["pending", "syncing"] as const) {
      const msg = makeMsg({ type: MessageType.audio, clientId: status });
      await db.messages.add(msg);
      await db.pendingOps.add({
        type: "send_file", roomId: msg.roomId, clientId: msg.clientId, status,
        retries: 0, maxRetries: 5, createdAt: msg.timestamp, payload: {},
      });
    }
    await db.messages.add(makeMsg({ clientId: "orphan" }));
    await db.messages.add(makeMsg({ clientId: "confirmed", eventId: "$confirmed" }));

    expect(await repo.recoverStuckMedia()).toBe(1);
    for (const id of ["pending", "syncing"]) {
      expect(await repo.getByClientId(id)).toMatchObject({ status: "pending", uploadProgress: 42 });
    }
    expect(await repo.getByClientId("confirmed")).toMatchObject({ status: "synced", eventId: "$confirmed" });
    expect((await repo.getByClientId("orphan"))?.status).toBe("failed");
  });

  it("recovers a confirmed voice left with a dead blob URL and no op by an older build", async () => {
    const file = { name: "voice.webm", type: "audio/webm", size: 9 };
    const localId = await db.messages.add(makeMsg({
      type: MessageType.audio, clientId: "voice", eventId: "$voice", localBlobUrl: "blob:old",
      fileInfo: { ...file, url: "blob:old", duration: 15 },
    }));
    const secrets = { keys: "voice-keys", block: 1, v: 2 };
    await db.attachments.add({
      messageLocalId: localId, fileName: file.name, mimeType: file.type, size: 9, status: "uploaded",
      remoteUrl: "mxc://server/voice", encryptionSecrets: secrets,
    });
    await repo.recoverStuckMedia();
    const restored = await db.messages.get(localId);
    expect(restored).toMatchObject({
      status: "synced", eventId: "$voice", fileInfo: { url: "mxc://server/voice", duration: 15, secrets },
    });
    expect(restored?.localBlobUrl).toBeUndefined();
    expect(restored?.uploadProgress).toBeUndefined();
    expect(await db.pendingOps.count()).toBe(0);
  });

  it("marks old pending media messages as failed", async () => {
    const id = await db.messages.add(makeMsg());

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(1);
    const msg = await db.messages.get(id);
    expect(msg!.status).toBe("failed");
    expect(msg!.uploadProgress).toBeUndefined();
  });

  it("does not touch recent pending media (within cutoff)", async () => {
    const id = await db.messages.add(
      makeMsg({ timestamp: Date.now() - 30_000, uploadProgress: 50 }),
    );

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(0);
    const msg = await db.messages.get(id);
    expect(msg!.status).toBe("pending");
    expect(msg!.uploadProgress).toBe(50);
  });

  it("does not touch pending text messages (no uploadProgress)", async () => {
    const id = await db.messages.add(
      makeMsg({ type: MessageType.text, uploadProgress: undefined }),
    );

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(0);
    const msg = await db.messages.get(id);
    expect(msg!.status).toBe("pending");
  });

  it("makes only the account's old unqueued text actionable, without guessing delivery or sending it", async () => {
    const owned = new MessageRepository(db, { address: "user1", getMatrixId: () => "@user1:server" });
    const text = { type: MessageType.text, uploadProgress: undefined };
    const orphan = makeMsg({ ...text, clientId: crypto.randomUUID() });
    await db.messages.bulkAdd([
      orphan,
      makeMsg({ ...text, clientId: "queued" }),
      makeMsg({ ...text, clientId: "other", senderMatrixId: "@user1:other" }),
      makeMsg({ ...text, clientId: "new", timestamp: Date.now() }),
    ]);
    await db.pendingOps.add({
      type: "send_message", roomId: orphan.roomId, clientId: "queued", status: "pending",
      retries: 0, maxRetries: 5, createdAt: orphan.timestamp, payload: {},
    });
    expect(await owned.recoverStuckMedia()).toBe(1);
    expect(await owned.getByClientId(orphan.clientId)).toMatchObject({ status: "failed", eventId: null });
    for (const id of ["queued", "other", "new"]) expect((await owned.getByClientId(id))?.status).toBe("pending");
    expect(await db.pendingOps.count()).toBe(1);
  });

  it("does not touch already-synced messages", async () => {
    const id = await db.messages.add(makeMsg({ status: "synced", uploadProgress: 100 }));

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(0);
    expect((await db.messages.get(id))!.status).toBe("synced");
  });

  it("does not touch already-failed messages", async () => {
    const id = await db.messages.add(makeMsg({ status: "failed", uploadProgress: 10 }));

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(0);
    expect((await db.messages.get(id))!.status).toBe("failed");
  });

  it("recovers stuck uploads across several rooms in one call", async () => {
    await db.messages.bulkAdd([
      makeMsg({ clientId: "a", roomId: "!a:server" }),
      makeMsg({ clientId: "b", roomId: "!a:server" }),
      makeMsg({ clientId: "c", roomId: "!b:server" }),
      makeMsg({ clientId: "d", roomId: "!c:server", status: "synced", uploadProgress: 100 }),
    ]);

    const count = await repo.recoverStuckMedia();

    expect(count).toBe(3);
    const byClient = new Map((await db.messages.toArray()).map((m) => [m.clientId, m]));
    for (const id of ["a", "b", "c"]) {
      expect(byClient.get(id)!.status).toBe("failed");
      expect(byClient.get(id)!.uploadProgress).toBeUndefined();
    }
    expect(byClient.get("d")!.status).toBe("synced");
  });

  it("respects custom maxAgeMs parameter", async () => {
    const id = await db.messages.add(makeMsg({ timestamp: Date.now() - 3 * 60 * 1000 }));

    expect(await repo.recoverStuckMedia(5 * 60 * 1000)).toBe(0);
    expect(await repo.recoverStuckMedia(1 * 60 * 1000)).toBe(1);
    expect((await db.messages.get(id))!.status).toBe("failed");
  });

  it("returns 0 on an empty database", async () => {
    expect(await repo.recoverStuckMedia()).toBe(0);
  });
});

describe("MessageRepository.cleanupCancelledUploads", () => {
  it("deletes old cancelled uploads in every room, keeps the rest", async () => {
    const old = Date.now() - 10 * 60 * 1000;
    await db.messages.bulkAdd([
      makeMsg({ clientId: "a", roomId: "!a:server", status: "cancelled", timestamp: old }),
      makeMsg({ clientId: "b", roomId: "!b:server", status: "cancelled", timestamp: old }),
      makeMsg({ clientId: "recent", roomId: "!a:server", status: "cancelled", timestamp: Date.now() - 60_000 }),
      makeMsg({ clientId: "pending", roomId: "!a:server", status: "pending", timestamp: old }),
    ]);

    const count = await repo.cleanupCancelledUploads();

    expect(count).toBe(2);
    const left = (await db.messages.toArray()).map((m) => m.clientId).sort();
    expect(left).toEqual(["pending", "recent"]);
  });

  it("returns 0 when nothing is cancelled", async () => {
    await db.messages.add(makeMsg());
    expect(await repo.cleanupCancelledUploads()).toBe(0);
  });
});
