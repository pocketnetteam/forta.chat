/** The chat message about a PKOIN transfer, queued by an older build and failed:
 *  Retry repeats that message only. The payment was made before it was queued. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { MessageType } from "@/entities/chat/model/types";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, seedRoom, waitTicks, waitUntilOpGone,
  type OutboundHarness,
} from "./sync-engine-test-helpers";

const TXID = "ab".repeat(32);
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn(async (_room: string, _content: { body: string }, _txnId: string) => "$sent"),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("SyncEngine — message about a transfer", () => {
  let h: OutboundHarness;
  let clientId: string;
  const transferInfo = { txId: TXID, amount: 5, from: DEFAULT_SENDER, to: "PPeer", message: "for lunch" };

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    matrix.sendEncryptedText.mockClear();
    h = createOutboundHarness({ cryptoPreset: "encryptReady" });
    await h.db.open();
    await seedRoom(h.db);
    const msg = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: JSON.stringify({ _transfer: true, ...transferInfo }),
      type: MessageType.transfer, transferInfo,
    });
    clientId = msg.clientId;
    await h.db.messages.update(msg.localId!, { status: "failed" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const LINK = `cipher:for lunch\nbastyon://i?stx=${TXID}`;

  it("Retry sends the link of the old transaction once, under the ID of the first attempt", async () => {
    await h.db.pendingOps.add({
      type: "send_transfer", roomId: DEFAULT_ROOM_ID, clientId, status: "failed", retries: 5, maxRetries: 5,
      createdAt: Date.now() - 90 * 24 * 3600_000, payload: transferInfo,
    });
    await h.engine.retryAllFailed();
    await waitTicks(10);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled(); // too old to turn up in the chat by itself

    await Promise.all([1, 2].map(() => h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId)));
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText.mock.calls.map(([room, content, txnId]) => [room, content.body, txnId]))
      .toEqual([[DEFAULT_ROOM_ID, LINK, clientId]]);
    expect(await h.db.pendingOps.count()).toBe(0);
    expect((await h.messages.getByClientId(clientId))?.status).toBe("synced");
  });

  it("without its job the bubble is sent as the link too, not as its stored JSON", async () => {
    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId);
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[1].body)).toEqual([LINK]);
  });
});
