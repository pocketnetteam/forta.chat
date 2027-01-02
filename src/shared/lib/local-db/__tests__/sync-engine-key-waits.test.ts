/**
 * Private chats: a message waits as long as the participants' keys are not known
 * (slow or unreachable PocketNet node, first /sync still running). The wait must
 * not use up its attempts, or later messages of the chat overtake it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, createRoomCryptoStub, DEFAULT_ROOM_ID, disposeSyncEngineHarness, pass, seedOp, seedRoom,
  sendTextViaQueue, useFakeClock, type OutboundHarness, type RoomCryptoStub,
} from "./sync-engine-test-helpers";

const MIN = 60_000;
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

/** Room crypto whose key requests go unanswered (45 s each) until `loadKeys()`. */
function roomWithoutKeys(): RoomCryptoStub & { loadKeys: () => void } {
  let state = "idle";
  return {
    ...createRoomCryptoStub("encryptReady"),
    ensureMembers: vi.fn(async () => {
      if (state === "loaded") return;
      state = "loading";
      await new Promise(resolve => setTimeout(resolve, 45_000));
      if (state === "loaded") return;
      state = "failed";
      throw new Error("participant keys not loaded");
    }),
    canBeEncrypt: () => state === "loaded",
    getKeysLoadState: () => state,
    prepare: vi.fn(async () => undefined),
    loadKeys: () => { state = "loaded"; },
  };
}

describe("SyncEngine — waiting for participant keys", () => {
  let h: OutboundHarness;
  let room: ReturnType<typeof roomWithoutKeys>;

  beforeEach(async () => {
    for (const m of ["error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    useFakeClock();
    room = roomWithoutKeys();
    h = createOutboundHarness({ cryptoByRoom: { [DEFAULT_ROOM_ID]: room } });
    await h.db.open();
    await seedRoom(h.db);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const op = (clientId: string) => h.db.pendingOps.where("clientId").equals(clientId).first();
  const delivered = () => matrix.sendEncryptedText.mock.calls.map(call => call[1].body);

  it("sends all messages in order as soon as the keys arrive, however late", async () => {
    const ids: string[] = [];
    for (const text of ["one", "two", "three"]) ids.push((await sendTextViaQueue(h, text)).clientId);
    await pass(30 * MIN, 5000);
    for (const id of ids) expect(await op(id)).toMatchObject({ status: expect.not.stringMatching("failed"), retries: 0 });
    expect(delivered()).toEqual([]);

    // Between two polls, up to half a minute before the next one.
    while ((await op(ids[0]))?.status !== "pending") await pass(1000);
    room.loadKeys();
    await h.engine.retryKeyFailures(DEFAULT_ROOM_ID); // stores.ts: onKeysLoaded
    await pass(500, 50);
    expect(delivered()).toEqual(["cipher:one", "cipher:two", "cipher:three"]);
  }, 30_000);

  it("asks less and less often", async () => {
    room.ensureMembers.mockImplementation(async () => { throw new Error("participant keys not loaded"); });
    await sendTextViaQueue(h, "one");
    await pass(MIN);
    const firstMinute = room.ensureMembers.mock.calls.length;
    await pass(9 * MIN);
    room.ensureMembers.mockClear();
    await pass(MIN);
    expect(firstMinute).toBeGreaterThan(10);
    expect(room.ensureMembers.mock.calls.length).toBeLessThanOrEqual(3);
  }, 30_000);

  it("a lookup that never answers does not use up attempts either", async () => {
    room.ensureMembers.mockImplementation(() => new Promise(() => undefined));
    const { clientId } = await sendTextViaQueue(h, "one", { maxRetries: 1 });
    await pass(5 * MIN);
    expect(await op(clientId)).toMatchObject({ status: expect.not.stringMatching("failed"), retries: 0 });
    room.ensureMembers.mockImplementation(async () => { room.loadKeys(); });
    await pass(2 * MIN);
    expect(delivered()).toEqual(["cipher:one"]);
  });

  it("gives up when the keys are loaded and somebody has none", async () => {
    room.ensureMembers.mockResolvedValue(undefined);
    room.getKeysLoadState = () => "loaded";
    room.canBeEncrypt = () => false;
    const { clientId } = await sendTextViaQueue(h, "one", { maxRetries: 2 });
    await pass(MIN);
    expect((await op(clientId))?.status).toBe("failed");
    expect((await h.messages.getByClientId(clientId))?.status).toBe("failed");
  });

  it("minutes spent on keys leave the full patience for an attempt the SDK still holds", async () => {
    room.loadKeys();
    const stillSending = Object.assign(new Error("still sending"), { name: "SendInFlightError" });
    matrix.sendEncryptedText.mockRejectedValue(stillSending);
    const id = await seedOp(h.db, { softWaitMs: 10 * MIN, keyWaitMs: 10 * MIN, maxRetries: 1, attempted: false });
    await h.engine.processQueue();
    await pass(30_000);
    expect(await h.db.pendingOps.get(id)).toMatchObject({ status: "pending", retries: 0 });
    await pass(MIN);
    expect((await h.db.pendingOps.get(id))?.status).toBe("failed");
  });
});
