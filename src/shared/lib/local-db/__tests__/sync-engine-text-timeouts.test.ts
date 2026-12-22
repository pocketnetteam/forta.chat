// @vitest-environment happy-dom
/**
 * Regression: the text send path had NO timeout around `encryptEvent` and
 * `sendEncryptedText` (the media path already had per-phase caps). A
 * silently dead crypto worker (Android WebView: the bridge's `send()` never
 * settles when the worker dies without an error event) or an orphaned SDK
 * send promise left the op in "syncing" forever: the 6-minute lease just
 * restarted the same hang, the message sat on "sending" with no failed
 * badge, and the room's FIFO blocked every later message. The engine must
 * convert the hang into retryable failures that end in a failed badge.
 *
 * fake-indexeddb settles via microtasks (no internal timers), so fake timers
 * here only gate the engine's own scheduling — DB queries are interleaved
 * with timer advancement to be safe either way.
 *
 * `setImmediate` is deliberately NOT faked: fake-indexeddb dispatches every
 * IDB task through `globalThis.setImmediate`, resolved at call time (its
 * build/cjs/lib/scheduling.js). Vitest's default toFake includes
 * setImmediate, which deadlocks all Dexie awaits the moment fake timers
 * install — the engine's clock (setTimeout/setInterval/Date) is still faked
 * so phase timeouts and backoff wakes fast-forward.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "fake-indexeddb/auto";

import {
  createOutboundHarness,
  disposeSyncEngineHarness,
  seedRoom,
  sendTextViaQueue,
  type OutboundHarness,
} from "./sync-engine-test-helpers";

const mockMatrix = {
  sendEncryptedText: vi.fn<
    (roomId: string, content: unknown, clientId?: string) => Promise<string>
  >(),
  sendText: vi.fn<
    (roomId: string, body: string, clientId?: string) => Promise<string>
  >(),
  isReady: vi.fn(() => true),
};

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => mockMatrix,
}));

describe("SyncEngine — text-send hangs end in a failed badge", () => {
  let h: OutboundHarness;

  beforeEach(async () => {
    mockMatrix.sendEncryptedText.mockReset();
    mockMatrix.sendText.mockReset();
    mockMatrix.isReady.mockReset();
    mockMatrix.isReady.mockReturnValue(true);
    mockMatrix.sendEncryptedText.mockImplementation(async () => "$server_event_id");
    mockMatrix.sendText.mockImplementation(async () => "$server_event_id");
    h = createOutboundHarness();
    await h.db.open();
    await seedRoom(h.db);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await disposeSyncEngineHarness(h);
  });

  /** Advance fake time in chunks until the op leaves the queue or fails.
   *  A hang that is NOT bounded by MESSAGE_ENCRYPT_TIMEOUT_MS (30 s) /
   *  SEND_EVENT_TIMEOUT_MS (20 s) never reaches "failed" — the budget
   *  running out here IS the regression signal. */
  async function advanceUntilFailed(clientId: string, chunks = 14): Promise<boolean> {
    for (let i = 0; i < chunks; i++) {
      const opQuery = h.db.pendingOps.where("clientId").equals(clientId).first();
      await vi.advanceTimersByTimeAsync(45_000);
      const op = await opQuery;
      if (!op) return true; // op gone (delivered) — not the hang case
      if (op.status === "failed") return true;
    }
    return false;
  }

  it("a hung encryptEvent fails the message instead of spinning forever", async () => {
    // setImmediate stays REAL (fake-indexeddb dispatches IDB tasks through
    // it at call time — see the file docblock); the engine's clock is faked.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    const hungEncrypt = vi.fn(() => new Promise<never>(() => { /* dead worker */ }));
    h.getRoomCrypto.mockImplementation(async () => ({
      ensureMembers: vi.fn(async () => undefined),
      canBeEncrypt: () => true,
      requiresEncryption: () => true,
      encryptEvent: hungEncrypt,
    }));

    const local = await sendTextViaQueue(h, "stuck forever?", { maxRetries: 2 });
    const failed = await advanceUntilFailed(local.clientId);

    expect(failed).toBe(true);
    const op = await h.db.pendingOps.where("clientId").equals(local.clientId).first();
    expect(op?.status).toBe("failed");
    // Both attempts timed out (30 s cap each) — the hang was bounded.
    expect(hungEncrypt).toHaveBeenCalledTimes(2);
    const msg = await h.db.messages.where("clientId").equals(local.clientId).first();
    expect(msg?.status).toBe("failed");
    expect(msg?.sendError).toMatch(/Message encrypt timed out/);
    // The hang must not be misreported as a keys problem (that would
    // soft-wait instead of failing).
    expect(msg?.sendError).not.toMatch(/keys/i);
  });

  it("a hung sendEncryptedText fails the message instead of spinning forever", async () => {
    // setImmediate stays REAL (fake-indexeddb dispatches IDB tasks through
    // it at call time — see the file docblock); the engine's clock is faked.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    mockMatrix.sendEncryptedText.mockImplementation(() => new Promise<never>(() => { /* orphaned SDK promise */ }));

    const local = await sendTextViaQueue(h, "stuck send?", { maxRetries: 2 });
    const failed = await advanceUntilFailed(local.clientId);

    expect(failed).toBe(true);
    const op = await h.db.pendingOps.where("clientId").equals(local.clientId).first();
    expect(op?.status).toBe("failed");
    // Both attempts timed out (20 s cap each) — the hang was bounded.
    expect(mockMatrix.sendEncryptedText).toHaveBeenCalledTimes(2);
    const msg = await h.db.messages.where("clientId").equals(local.clientId).first();
    expect(msg?.status).toBe("failed");
    expect(msg?.sendError).toMatch(/Send event timed out/);
  });

  it("a later message in the same room is not blocked by the failed head op", async () => {
    // setImmediate stays REAL (fake-indexeddb dispatches IDB tasks through
    // it at call time — see the file docblock); the engine's clock is faked.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    // First message: encryption hangs and eventually fails.
    let hang = true;
    h.getRoomCrypto.mockImplementation(async () => ({
      ensureMembers: vi.fn(async () => undefined),
      canBeEncrypt: () => true,
      requiresEncryption: () => true,
      encryptEvent: vi.fn(async (text: string) => {
        if (hang) return new Promise<never>(() => { /* dead worker */ });
        return { msgtype: "m.encrypted", body: `cipher:${text}` };
      }),
    }));

    const stuck = await sendTextViaQueue(h, "first", { maxRetries: 1 });
    expect(await advanceUntilFailed(stuck.clientId)).toBe(true);

    // Keys recovered; a NEW message must flow even though the first one
    // failed (the failed head op is out of the queue, FIFO unblocked).
    hang = false;
    const next = await sendTextViaQueue(h, "second", { maxRetries: 1 });
    for (let i = 0; i < 6; i++) {
      const opQuery = h.db.pendingOps.where("clientId").equals(next.clientId).first();
      await vi.advanceTimersByTimeAsync(45_000);
      const op = await opQuery;
      if (!op) break;
    }
    await expect(
      h.db.messages.where("clientId").equals(next.clientId).first(),
    ).resolves.toMatchObject({ status: "synced" });
    expect(mockMatrix.sendEncryptedText).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: "cipher:second" }),
      next.clientId,
    );
  });
});
