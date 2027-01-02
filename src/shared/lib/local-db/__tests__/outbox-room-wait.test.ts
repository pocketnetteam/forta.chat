import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, createRoomCryptoStub, DEFAULT_ROOM_ID, deferred, disposeSyncEngineHarness, seedRoom,
  sendTextViaQueue, waitUntilOpGone, type OutboundHarness, type RoomCryptoStub,
} from "./sync-engine-test-helpers";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const OTHER_ROOM = "!other:server";

describe("SyncEngine.getRoomWait", () => {
  let h: OutboundHarness;
  let slowRoom: RoomCryptoStub;

  beforeEach(async () => {
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    slowRoom = createRoomCryptoStub("encryptReady");
    h = createOutboundHarness({ cryptoByRoom: { [DEFAULT_ROOM_ID]: slowRoom } });
    await h.db.open();
    await seedRoom(h.db);
  });
  afterEach(() => disposeSyncEngineHarness(h));

  it("names the missing keys while a slow node holds one chat, then clears", async () => {
    const keys = deferred<undefined>();
    slowRoom.ensureMembers.mockReturnValue(keys.promise);
    const { clientId } = await sendTextViaQueue(h, "hello");
    await vi.waitFor(() => expect(slowRoom.ensureMembers).toHaveBeenCalled());

    expect(await h.engine.getRoomWait(DEFAULT_ROOM_ID)).toMatchObject({ count: 1, reason: "keys" });
    expect(await h.engine.getRoomWait(OTHER_ROOM)).toBeNull();

    keys.resolve(undefined);
    await waitUntilOpGone(h.db, clientId);
    expect(await h.engine.getRoomWait(DEFAULT_ROOM_ID)).toBeNull();
  });

  it("still names the keys between two attempts", async () => {
    slowRoom.ensureMembers.mockRejectedValue(new Error("participant keys not loaded"));
    slowRoom.getKeysLoadState = () => "failed";
    const { clientId } = await sendTextViaQueue(h, "hello");
    await vi.waitFor(async () => {
      const op = await h.db.pendingOps.where("clientId").equals(clientId).first();
      expect(op).toMatchObject({ status: "pending", softWaitMs: expect.any(Number) });
    });
    expect(await h.engine.getRoomWait(DEFAULT_ROOM_ID)).toMatchObject({ count: 1, reason: "keys" });
  });

  it("names the server when the keys are there but the send is not confirmed", async () => {
    const sent = deferred<string>();
    matrix.sendEncryptedText.mockReturnValue(sent.promise);
    const { clientId } = await sendTextViaQueue(h, "hello");
    await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalled());
    expect(await h.engine.getRoomWait(DEFAULT_ROOM_ID)).toMatchObject({ count: 1, reason: "server" });
    sent.resolve("$1");
    await waitUntilOpGone(h.db, clientId);
  });
});
