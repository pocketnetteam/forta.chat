import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { SyncEngine } from "./sync-engine";
import { ChatDatabase, type PendingOperation } from "./schema";
import { disposeSyncEngineHarness } from "./__tests__/sync-engine-test-helpers";

// Stubs so the SyncEngine constructor is satisfied — we only exercise
// setOnline() side effects, not the actual processQueue() operation path.
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    isReady: () => true,
    sendEncryptedText: vi.fn(() => "$evt_server"),
    sendText: vi.fn(() => "$evt_server"),
    uploadContentMxc: vi.fn(() => "mxc://s/u"),
  }),
}));

describe("SyncEngine.setOnline — retryAllFailed on transition to online", () => {
  let db: ChatDatabase;
  let engine: SyncEngine | null = null;

  beforeEach(() => {
    db = new ChatDatabase("test-sync-engine-online");
    engine = null;
  });

  afterEach(async () => {
    if (engine) {
      await disposeSyncEngineHarness({ engine, db });
      engine = null;
    } else {
      try {
        await db.close();
      } catch {
        // already closed
      }
      await db.delete();
    }
  });

  it("re-arms failed ops back to pending when the app comes online", async () => {
    // Seed two failed ops older than the transition
    await db.pendingOps.bulkAdd([
      {
        type: "send_message",
        roomId: "!r1:s",
        payload: { content: "hello" },
        status: "failed",
        retries: 5,
        maxRetries: 5,
        createdAt: Date.now() - 60_000,
        errorMessage: "network",
        clientId: "client_failed_1",
      },
      {
        type: "send_message",
        roomId: "!r1:s",
        payload: { content: "world" },
        status: "failed",
        retries: 5,
        maxRetries: 5,
        createdAt: Date.now() - 30_000,
        errorMessage: "network",
        clientId: "client_failed_2",
      },
    ] as Omit<PendingOperation, "id">[]);

    const messageRepo = {
      confirmSent: vi.fn(),
      getByEventId: vi.fn(),
      updateStatus: vi.fn(),
      updateReactions: vi.fn(),
      getByClientId: vi.fn(),
    };
    const roomRepo = {
      updateRoom: vi.fn(),
      syncLastMessageLocalStatus: vi.fn(),
    };

    engine = new SyncEngine(
      db,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageRepo as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      roomRepo as any,
      async () => undefined,
    );

    // Simulate offline → online transition
    engine.setOnline(false);
    engine.setOnline(true);

    // The reconnect handler starts an IndexedDB retry asynchronously.
    await vi.waitFor(async () => {
      const remaining = await db.pendingOps.where("status").equals("failed").count();
      expect(remaining).toBe(0);
    });
  });
});
