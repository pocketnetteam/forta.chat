/** The device clock was ahead while a message waited and is then corrected:
 *  times already stored lie in the future and must not block the chat. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, disposeSyncEngineHarness, networkFault, pass, seedOp, seedRoom, sendTextViaQueue,
  useFakeClock, type OutboundHarness,
} from "./sync-engine-test-helpers";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("SyncEngine — corrected device clock", () => {
  let h: OutboundHarness;
  beforeEach(async () => {
    for (const m of ["error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    useFakeClock();
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  it.each([24 * 3600_000, 40 * 60_000])("a retry scheduled %s ms ahead by the wrong clock does not block the chat", async (ahead) => {
    const real = Date.now();
    vi.setSystemTime(real + ahead);
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("connection"));
    const first = await sendTextViaQueue(h, "one");
    await pass(1000, 50);
    expect(await h.db.pendingOps.where("clientId").equals(first.clientId).first()).toMatchObject({ status: "pending", retries: 1 });

    vi.setSystemTime(real);
    await sendTextViaQueue(h, "two");
    await pass(1000, 50);
    expect(matrix.sendEncryptedText.mock.calls.slice(1).map(call => call[1].body)).toEqual(["one", "two"]);
    expect(await h.db.pendingOps.count()).toBe(0);
  });

  it("a claim stamped by the wrong clock is released like any stranded one", async () => {
    const id = await seedOp(h.db, { status: "syncing", lastAttemptAt: Date.now() + 24 * 3600_000 });
    await pass(35_000);
    expect(await h.db.pendingOps.get(id)).toBeUndefined();
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[0])).toEqual([DEFAULT_ROOM_ID]);
  });
});
