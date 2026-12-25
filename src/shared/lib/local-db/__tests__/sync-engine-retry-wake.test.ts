/**
 * Regression: a retry that becomes due between the claim pass and the
 * wake-up lookup of one processTick must still get a wake-up timer.
 *
 * claimDueOp saw the op as not yet due (`nextAttemptAt > now`). The lookup
 * that follows read a later `Date.now()` and searched strictly above it, so
 * an op whose `nextAttemptAt` equalled the new `now` matched neither query.
 * No timer was set and the retry waited for the 30 s watchdog. On a slow CI
 * runner this failed `sync-engine-upload-retry.test.ts` ("pendingOps queue
 * did not drain in time"); in the app a failed send retried 30 s late.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import Dexie from "dexie";
import "fake-indexeddb/auto";
import { SyncEngine } from "../sync-engine";
import type { PendingOperation } from "../schema";
import { disposeSyncEngineHarness } from "./sync-engine-test-helpers";

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({}),
}));

class TestDb extends Dexie {
  pendingOps!: Dexie.Table<PendingOperation, number>;

  constructor(name: string) {
    super(name, { indexedDB, IDBKeyRange });
    this.version(1).stores({
      pendingOps: "++id, [roomId+createdAt], status, clientId, [status+nextAttemptAt]",
    });
  }
}

interface EngineInternals {
  processTick(): Promise<void>;
  claimDueOp(): Promise<PendingOperation | null>;
  scheduled: boolean;
  scheduledAt: number;
}

let h: { db: TestDb; engine: SyncEngine } | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (h) await disposeSyncEngineHarness(h);
  h = null;
});

describe("SyncEngine retry wake-up", () => {
  it("does not spin while an upload owns the room and the text behind it is already due", async () => {
    const db = new TestDb(`upload-wake-${Date.now()}-${Math.random()}`);
    const engine = new SyncEngine(db as never, {} as never, {} as never, vi.fn() as never);
    h = { db, engine };
    const common = {
      roomId: "!room:server", payload: {}, retries: 0, maxRetries: 5, createdAt: Date.now(), nextAttemptAt: 0,
    };
    await db.pendingOps.bulkAdd([
      { ...common, type: "send_file", status: "syncing", clientId: "voice" },
      { ...common, type: "send_message", status: "pending", clientId: "text" },
    ]);
    const internals = engine as unknown as EngineInternals;
    await internals.processTick();
    expect(internals.scheduled).toBe(false);
  });

  it("schedules a wake for a retry that turns due right after the claim pass", async () => {
    const db = new TestDb(`retry-wake-${Date.now()}-${Math.random()}`);
    await db.open();
    const engine = new SyncEngine(db as never, {} as never, {} as never, vi.fn() as never);
    h = { db, engine };

    const dueAt = Date.now() + 60_000;
    await db.pendingOps.add({
      type: "send_message",
      roomId: "!room:server",
      payload: {},
      status: "pending",
      retries: 1,
      maxRetries: 5,
      createdAt: 1,
      clientId: "cli_wake",
      nextAttemptAt: dueAt,
    } as PendingOperation);

    // The claim pass runs 1 ms before the retry is due; the clock reaches
    // `dueAt` as soon as it returns.
    let clock = dueAt - 1;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const internals = engine as unknown as EngineInternals;
    const claim = internals.claimDueOp.bind(engine);
    vi.spyOn(internals, "claimDueOp").mockImplementation(async () => {
      const op = await claim();
      clock = dueAt;
      return op;
    });

    await internals.processTick();

    expect(internals.scheduled).toBe(true);
    expect(internals.scheduledAt).toBeLessThanOrEqual(dueAt);
  });
});
