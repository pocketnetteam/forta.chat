/**
 * SyncEngine in-attempt upload retry (forta-bugs#831 / #725 / #423 / WEE-50).
 *
 * Flaky Android cell links drop the first upload POST even when the rest of
 * the pipeline is healthy. Pre-fix, the whole `send_file` op failed and the
 * user waited out the queue-level 1-30s backoff before anything happened.
 * The new in-attempt retry burns through transient errors within ~6 s,
 * leaving the queue-level retries as a fallback for genuinely persistent
 * failures.
 *
 * These tests pin three behaviours:
 *   1. A transient first failure must NOT propagate — the upload retries and
 *      the op completes within the same processTick.
 *   2. A "too large" error (nginx/Matrix 413) must short-circuit immediately
 *      at both the in-attempt and queue levels — retrying just delays a
 *      deterministic failure and leaves the bubble spinner spinning.
 *   3. After exhausting the in-attempt budget, the op falls back to the
 *      queue's exponential-backoff retry path (delete-on-success once the
 *      next attempt succeeds).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Dexie from "dexie";
import "fake-indexeddb/auto";
import { SyncEngine } from "../sync-engine";
import type { PendingOperation, LocalMessage, LocalRoom, LocalAttachment } from "../schema";
import { disposeSyncEngineHarness } from "./sync-engine-test-helpers";

// --- Mocks -------------------------------------------------------------------

const mockMatrix = {
  sendEncryptedText: vi.fn<
    (roomId: string, content: unknown, txnId?: string) => Promise<string>
  >(async () => "$server_event_id"),
  sendText: vi.fn<(roomId: string, text: string, txnId?: string) => Promise<string>>(
    async () => "$server_event_id",
  ),
  sendReaction: vi.fn<(roomId: string, eventId: string, emoji: string) => Promise<string>>(
    async () => "$reaction_id",
  ),
  redactEvent: vi.fn<(roomId: string, eventId: string) => Promise<void>>(async () => undefined),
  sendPollStart: vi.fn<(roomId: string, content: unknown) => Promise<string>>(
    async () => "$poll_id",
  ),
  sendPollResponse: vi.fn<(roomId: string, content: unknown) => Promise<void>>(
    async () => undefined,
  ),
  uploadContent: vi.fn<
    (
      blob: Blob,
      progress?: (p: { loaded: number; total: number }) => void,
      signal?: AbortSignal,
    ) => Promise<string>
  >(),
  uploadContentMxc: vi.fn<(blob: Blob) => Promise<string>>(async () => "mxc://server/file"),
};

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => mockMatrix,
}));

// Short upload deadline so the stalled-upload test runs in real time.
const uploadDeadline = vi.hoisted(() => ({ ms: 0 }));
vi.mock("../media-upload-deadline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media-upload-deadline")>();
  return {
    ...actual,
    mediaUploadTimeoutMs: (size: number) => uploadDeadline.ms || actual.mediaUploadTimeoutMs(size),
  };
});

// --- Test DB -----------------------------------------------------------------

class TestDb extends Dexie {
  messages!: Dexie.Table<LocalMessage, number>;
  rooms!: Dexie.Table<LocalRoom, string>;
  pendingOps!: Dexie.Table<PendingOperation, number>;
  attachments!: Dexie.Table<LocalAttachment, number>;
  users!: Dexie.Table<{ address: string }, string>;
  syncState!: Dexie.Table<{ key: string; value: string | number }, string>;
  decryptionQueue!: Dexie.Table<{ id?: number; status: string }, number>;
  listenedMessages!: Dexie.Table<{ messageId: string }, string>;

  constructor(name: string) {
    super(name, { indexedDB, IDBKeyRange });
    this.version(1).stores({
      messages:
        "++localId, eventId, clientId, [roomId+timestamp], [roomId+status], senderId",
      rooms: "id, updatedAt, membership, isDeleted",
      pendingOps:
        "++id, [roomId+createdAt], status, clientId, [status+nextAttemptAt]",
      attachments: "++id, messageLocalId, status",
      users: "address, updatedAt",
      syncState: "key",
      decryptionQueue: "++id, status, [status+nextAttemptAt]",
      listenedMessages: "messageId",
    });
  }
}

interface Harness {
  db: TestDb;
  engine: SyncEngine;
  messageRepo: {
    confirmSent: ReturnType<typeof vi.fn>;
    confirmMediaSent: ReturnType<typeof vi.fn>;
    updateStatus: ReturnType<typeof vi.fn>;
    getByEventId: ReturnType<typeof vi.fn>;
    updateReactions: ReturnType<typeof vi.fn>;
    getByClientId: ReturnType<typeof vi.fn>;
    updateUploadProgress: ReturnType<typeof vi.fn>;
  };
}

function makeHarness(name: string): Harness {
  const db = new TestDb(name);
  const messageRepo = {
    confirmSent: vi.fn(async () => undefined),
    confirmMediaSent: vi.fn(async () => undefined),
    updateStatus: vi.fn(async () => undefined),
    getByEventId: vi.fn(async () => undefined),
    updateReactions: vi.fn(async () => undefined),
    getByClientId: vi.fn(async () => undefined),
    updateUploadProgress: vi.fn(async () => undefined),
  };
  const roomRepo = { updateRoom: vi.fn(async () => undefined), syncLastMessageLocalStatus: vi.fn(async () => undefined) };
  const getRoomCrypto = vi.fn(async () => undefined);
  const engine = new SyncEngine(
    db as never,
    messageRepo as never,
    roomRepo as never,
    getRoomCrypto as never,
  );
  return { db, engine, messageRepo };
}

async function seedAttachment(db: TestDb): Promise<number> {
  const blob = new Blob(["x".repeat(100)], { type: "image/jpeg" });
  return db.attachments.add({
    messageLocalId: 1,
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    size: 100,
    localBlob: blob,
    status: "local",
  } as LocalAttachment);
}

async function seedFileOp(db: TestDb, clientId: string, attachmentId: number): Promise<void> {
  await db.pendingOps.add({
    type: "send_file",
    roomId: "!room:server",
    payload: {
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      msgtype: "m.image",
      attachmentId,
    },
    status: "pending",
    retries: 0,
    maxRetries: 5,
    createdAt: Date.now(),
    clientId,
    nextAttemptAt: 0,
  } as PendingOperation);
}

async function waitForProcessed(db: TestDb, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = await db.pendingOps.count();
    if (remaining === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("pendingOps queue did not drain in time");
}

describe("SyncEngine.syncSendFile — upload retry (WEE-50)", () => {
  let h: Harness;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (h) await disposeSyncEngineHarness(h);
  });

  it("retries a transient upload failure within the same op", async () => {
    h = makeHarness(`upload-retry-${Date.now()}-${Math.random()}`);
    await h.db.open();

    // First attempt drops with a generic "Failed to fetch" — second succeeds.
    let attempt = 0;
    mockMatrix.uploadContent.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError("Failed to fetch");
      return "https://server/_matrix/media/r0/download/server/ok";
    });

    const attachmentId = await seedAttachment(h.db);
    await seedFileOp(h.db, "cli_blip", attachmentId);

    await h.engine.processQueue();
    await waitForProcessed(h.db);

    // Two upload attempts, single send_file op succeeded (no queue retry).
    expect(mockMatrix.uploadContent).toHaveBeenCalledTimes(2);
    expect(h.messageRepo.confirmMediaSent).toHaveBeenCalledTimes(1);
  });

  it("reuses the finished upload when only the send-event step failed", async () => {
    // Regression: every queue retry encrypted and uploaded the whole file
    // again, even when the upload had succeeded and only the event PUT timed
    // out — on a slow link the retries never got past the upload.
    h = makeHarness(`upload-reuse-${Date.now()}-${Math.random()}`);
    await h.db.open();

    mockMatrix.uploadContent.mockResolvedValue("https://server/_matrix/media/r0/download/server/once");
    mockMatrix.sendEncryptedText
      .mockRejectedValueOnce(new Error("Send event timed out after 15000ms"))
      .mockResolvedValue("$sent");

    const attachmentId = await seedAttachment(h.db);
    await seedFileOp(h.db, "cli_reuse", attachmentId);

    await h.engine.processQueue();
    await waitForProcessed(h.db);

    expect(mockMatrix.uploadContent).toHaveBeenCalledTimes(1);
    expect(mockMatrix.sendEncryptedText).toHaveBeenCalledTimes(2);
    const urls = mockMatrix.sendEncryptedText.mock.calls.map(
      ([, content]) => (content as { url: string }).url,
    );
    expect(urls).toEqual([
      "https://server/_matrix/media/r0/download/server/once",
      "https://server/_matrix/media/r0/download/server/once",
    ]);
    expect(h.messageRepo.confirmMediaSent).toHaveBeenCalledTimes(1);
  });

  it("does not spend a retry while the SDK is still sending the same txnId", async () => {
    // Regression: an SDK rate-limit wait kept the event "sending"; every
    // SyncEngine retry hit it, burned the budget and showed a false failed
    // badge on a message the SDK then delivered.
    h = makeHarness(`in-flight-${Date.now()}-${Math.random()}`);
    await h.db.open();

    mockMatrix.uploadContent.mockResolvedValue("https://server/_matrix/media/r0/download/server/x");
    const inFlight = Object.assign(new Error("earlier attempt is sending"), { name: "SendInFlightError" });
    mockMatrix.sendEncryptedText.mockRejectedValueOnce(inFlight).mockResolvedValue("$sent");

    const attachmentId = await seedAttachment(h.db);
    await h.db.pendingOps.add({
      type: "send_file",
      roomId: "!room:server",
      payload: { fileName: "photo.jpg", mimeType: "image/jpeg", msgtype: "m.image", attachmentId },
      status: "pending",
      retries: 0,
      // One real failure would already mark it failed.
      maxRetries: 1,
      createdAt: Date.now(),
      clientId: "cli_in_flight",
      nextAttemptAt: 0,
    } as PendingOperation);

    await h.engine.processQueue();
    await waitForProcessed(h.db);

    expect(mockMatrix.sendEncryptedText).toHaveBeenCalledTimes(2);
    expect(h.messageRepo.confirmMediaSent).toHaveBeenCalledTimes(1);
    expect(h.messageRepo.updateStatus).not.toHaveBeenCalledWith(expect.anything(), "failed");
  });

  it("uploads again when the earlier attempt did not finish the upload", async () => {
    h = makeHarness(`upload-unfinished-${Date.now()}-${Math.random()}`);
    await h.db.open();

    mockMatrix.uploadContent.mockResolvedValue("https://server/_matrix/media/r0/download/server/fresh");
    const attachmentId = await seedAttachment(h.db);
    // A crash mid-upload leaves the attachment "uploading" without a URL.
    await h.db.attachments.update(attachmentId, { status: "uploading" });
    await seedFileOp(h.db, "cli_unfinished", attachmentId);

    await h.engine.processQueue();
    await waitForProcessed(h.db);

    expect(mockMatrix.uploadContent).toHaveBeenCalledTimes(1);
    const [, content] = mockMatrix.sendEncryptedText.mock.calls[0];
    expect((content as { url: string }).url).toBe(
      "https://server/_matrix/media/r0/download/server/fresh",
    );
  });

  it("cancels a stalled upload when its deadline passes", async () => {
    // Regression: the deadline only stopped waiting; the XHR kept uploading
    // and the retry started a second copy of the file beside it.
    h = makeHarness(`upload-deadline-${Date.now()}-${Math.random()}`);
    await h.db.open();
    uploadDeadline.ms = 300;

    const signals: AbortSignal[] = [];
    mockMatrix.uploadContent.mockImplementation(
      (_blob, _progress, signal) =>
        new Promise<string>((_, reject) => {
          signals.push(signal!);
          signal!.addEventListener("abort", () => reject(new DOMException("Upload cancelled", "AbortError")));
        }),
    );

    const attachmentId = await seedAttachment(h.db);
    await h.db.pendingOps.add({
      type: "send_file",
      roomId: "!room:server",
      payload: { fileName: "photo.jpg", mimeType: "image/jpeg", msgtype: "m.image", attachmentId },
      status: "pending",
      retries: 0,
      maxRetries: 1,
      createdAt: Date.now(),
      clientId: "cli_deadline",
      nextAttemptAt: 0,
    } as PendingOperation);

    try {
      await h.engine.processQueue();
      await vi.waitFor(async () => {
        const op = await h.db.pendingOps.where("clientId").equals("cli_deadline").first();
        expect(op?.status).toBe("failed");
      }, { timeout: 5_000 });

      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      const op = await h.db.pendingOps.where("clientId").equals("cli_deadline").first();
      expect(op?.errorMessage).toContain("Media upload timed out after 300ms");
    } finally {
      uploadDeadline.ms = 0;
    }
  });

  it("renews the claim lease while a long upload runs", async () => {
    // A large file may upload for longer than the 6-minute claim lease; the
    // watchdog of another tab must not hand the op out again meanwhile.
    h = makeHarness(`upload-lease-${Date.now()}-${Math.random()}`);
    await h.db.open();
    // Only intervals are faked: Dexie and the engine's timeouts stay real.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    let release!: (url: string) => void;
    let started!: () => void;
    const uploadStarted = new Promise<void>((r) => { started = r; });
    mockMatrix.uploadContent.mockImplementation(
      () => new Promise<string>((resolve) => { release = resolve; started(); }),
    );

    const attachmentId = await seedAttachment(h.db);
    await seedFileOp(h.db, "cli_lease", attachmentId);

    try {
      await h.engine.processQueue();
      await uploadStarted;
      const claimed = (await h.db.pendingOps.where("clientId").equals("cli_lease").first())!;
      expect(claimed.status).toBe("syncing");

      await new Promise((r) => setTimeout(r, 5));
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(async () => {
        const op = await h.db.pendingOps.where("clientId").equals("cli_lease").first();
        expect(op!.lastAttemptAt!).toBeGreaterThan(claimed.lastAttemptAt!);
      });

      release("https://server/_matrix/media/r0/download/server/lease");
      await waitForProcessed(h.db);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT retry a 'too large' upload failure", async () => {
    h = makeHarness(`upload-413-${Date.now()}-${Math.random()}`);
    await h.db.open();

    // Seed the optimistic message so markMessageFailed has a row to update.
    await h.db.messages.add({
      clientId: "cli_too_large",
      roomId: "!room:server",
      senderId: "@me:server",
      type: "video",
      content: "",
      timestamp: Date.now(),
      status: "pending",
      uploadProgress: 42,
      fileInfo: { name: "clip.mp4", type: "video/mp4", size: 52_000_000 },
    } as LocalMessage);

    mockMatrix.uploadContent.mockImplementation(async () => {
      // Same shape xhr-upload throws for nginx 413 (HTML body, not Matrix JSON).
      throw new Error("Upload failed: status 413");
    });

    const attachmentId = await seedAttachment(h.db);
    await seedFileOp(h.db, "cli_too_large", attachmentId);

    await h.engine.processQueue();
    // Wait for the attempt itself (a fixed 50 ms is not enough when files run
    // in parallel), then give a retry the chance to show up.
    await vi.waitFor(() => expect(mockMatrix.uploadContent).toHaveBeenCalled(), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 50));

    // Only one upload attempt — fatal error short-circuits the in-attempt loop.
    expect(mockMatrix.uploadContent).toHaveBeenCalledTimes(1);

    // Queue-level retries must also stop: op + message flip to failed on the
    // first 413 so the bubble drops the spinner instead of spinning for minutes.
    await vi.waitFor(async () => {
      const op = await h.db.pendingOps.where("clientId").equals("cli_too_large").first();
      expect(op?.status).toBe("failed");
    });
    expect(h.messageRepo.updateStatus).toHaveBeenCalledWith(
      { clientId: "cli_too_large" },
      "failed",
      expect.stringMatching(/413|too large/i),
    );

    // confirmMediaSent must never run for an upload that never succeeded.
    expect(h.messageRepo.confirmMediaSent).not.toHaveBeenCalled();
  });

  it("performs the full in-attempt budget before bubbling to queue retry", async () => {
    h = makeHarness(`upload-exhaust-${Date.now()}-${Math.random()}`);
    await h.db.open();

    // Always-failing transient error — saturates the in-attempt budget and
    // then surfaces to the queue-level retry path. Tracked in a closure so
    // the assertion can verify the exact attempt count.
    let perOpAttempts = 0;
    mockMatrix.uploadContent.mockImplementation(async () => {
      perOpAttempts += 1;
      throw new TypeError("Failed to fetch");
    });

    const attachmentId = await seedAttachment(h.db);
    // maxRetries=0 so the queue does NOT reschedule the op for another execution
    // after the in-attempt budget is exhausted — keeps the test fast and the
    // attempt count deterministic.
    await h.db.pendingOps.add({
      type: "send_file",
      roomId: "!room:server",
      payload: {
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        msgtype: "m.image",
        attachmentId,
      },
      status: "pending",
      retries: 0,
      maxRetries: 0,
      createdAt: Date.now(),
      clientId: "cli_exhaust",
      nextAttemptAt: 0,
    } as PendingOperation);

    await h.engine.processQueue();

    // Wait until the engine records the op as failed (maxRetries=0 → first
    // exhausted run marks it failed; no further attempts).
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const op = await h.db.pendingOps
        .where("clientId")
        .equals("cli_exhaust")
        .first();
      if (op?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Initial attempt + 3 retry slots = 4 calls inside one execution. Anything
    // less would mean the retry loop short-circuited a transient error.
    expect(perOpAttempts).toBe(4);
    expect(h.messageRepo.confirmMediaSent).not.toHaveBeenCalled();
  }, 20_000);
});
