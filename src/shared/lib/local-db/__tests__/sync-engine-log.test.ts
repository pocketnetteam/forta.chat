/** Users send us their logs. The outbox lines must show why a message hangs and
 *  must not contain what it says. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, createRoomCryptoStub, disposeSyncEngineHarness, pass, seedRoom, sendTextViaQueue, useFakeClock,
  type OutboundHarness,
} from "./sync-engine-test-helpers";

const MIN = 60_000;
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("SyncEngine — log lines", () => {
  let h: OutboundHarness;
  let lines: string[];

  beforeEach(async () => {
    lines = [];
    for (const m of ["error", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    matrix.isReady.mockReset().mockReturnValue(true);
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

  const matching = (pattern: RegExp) => lines.filter(line => pattern.test(line));

  it("tells the story of a message that is given up, taken back and delivered", async () => {
    matrix.sendEncryptedText.mockRejectedValue(new Error("could not send 'secret words' to https://server"));
    await sendTextViaQueue(h, "secret words");
    await sendTextViaQueue(h, "and more");
    await pass(MIN);
    expect(matching(/room waits \(Error\): room=!room:server op=1 send_message .*behind=1/)).toHaveLength(1);
    expect(matching(/send_message gave up after 5 attempts \(Error\): op=1 room=!room:server/)).toHaveLength(1);

    matrix.sendEncryptedText.mockImplementation(async (_room, _content, id) => "$" + id);
    h.engine.noteSyncState("ERROR");
    h.engine.noteSyncState("SYNCING");
    await pass(3000, 100);
    expect(matching(/re-armed \(\/sync fails\): 1:send_message; left to the user: none/)).toHaveLength(1);
    expect(matching(/send_message done: op=1 /)).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/secret|more|https/);
  });

  it("says why a failed message is left to the user", async () => {
    matrix.sendEncryptedText.mockRejectedValue(Object.assign(new Error("no"), { errcode: "M_FORBIDDEN", httpStatus: 403 }));
    await sendTextViaQueue(h, "one");
    await pass(MIN);
    expect(matching(/gave up after 5 attempts \(M_FORBIDDEN HTTP 403\)/)).toHaveLength(1);
    h.engine.setOnline(true, true);
    await pass(1000, 100);
    expect(matching(/re-armed \(network switched\): none; left to the user: 1:send_message\(refused by the server\)/)).toHaveLength(1);
  });

  it("repeats the cause of a long wait about once a minute, not with every poll", async () => {
    const room = createRoomCryptoStub("keysLoading");
    h.getRoomCrypto.mockResolvedValue(room);
    await sendTextViaQueue(h, "one");
    await pass(10 * MIN);
    const waits = matching(/room waits \(keys loading\)/);
    expect(room.ensureMembers.mock.calls.length).toBeGreaterThan(20);
    expect(waits.length).toBeGreaterThanOrEqual(6);
    expect(waits.length).toBeLessThanOrEqual(11);
    expect(matching(/send_message start/)).toHaveLength(1);
  });

  it("names a chat client that is not connected", async () => {
    matrix.isReady.mockReturnValue(false);
    await sendTextViaQueue(h, "one");
    await pass(30_000);
    expect(matching(/room waits \(chat client not connected\)/)).toHaveLength(1);
  });
});
