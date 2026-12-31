import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, networkFault,
  seedOp, seedRoom, waitTicks, waitUntilOpGone, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { EventWriter } from "../event-writer";
import { UserRepository } from "../user-repository";
import { MessageType } from "@/entities/chat/model/types";
import { PAIRING_LINE_CONTENT, PAIRING_REQUEST_TEMPLATE } from "@/shared/lib/bastywin-pair";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  redactEvent: vi.fn(async () => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const SECRET = "bastywin-pair:v1:Ab3_-fGh1jKlMnOpQrStUw";

/** A text good only for a while and only encrypted (a Bastywin pairing code). */
describe("outbox — a text with limits", () => {
  let h: OutboundHarness;
  let logged: string[];

  beforeEach(async () => {
    logged = [];
    for (const level of ["error", "warn", "info", "log", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(a => a instanceof Error ? a.message : JSON.stringify(a)).join(" ")); });
    }
    matrix.isReady.mockReset().mockReturnValue(true);
    matrix.sendEncryptedText.mockReset().mockResolvedValue("$sent");
    h = createOutboundHarness();
    await h.db.open();
    await seedRoom(h.db);
    const writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
    h.engine.onExpired = (clientId) => writer.deleteUnsentMessage(clientId, true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const send = async (expiresAt = Date.now() + 60_000) => {
    const row = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: PAIRING_LINE_CONTENT, type: MessageType.system,
      systemMeta: { template: PAIRING_REQUEST_TEMPLATE, senderAddr: DEFAULT_SENDER },
    });
    await h.engine.enqueue("send_message", DEFAULT_ROOM_ID, { content: SECRET, expiresAt, encryptedOnly: true }, row.clientId);
    return row.clientId;
  };
  const row = (clientId: string) => h.messages.getByClientId(clientId);

  it("goes out encrypted in time and leaves no trace of itself on the device", async () => {
    const clientId = await send();
    await waitUntilOpGone(h.db, clientId);

    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
    expect(matrix.sendEncryptedText.mock.calls[0][1]).toMatchObject({ msgtype: "m.encrypted" });
    expect(await row(clientId)).toMatchObject({ eventId: "$sent", status: "synced", type: MessageType.system, content: PAIRING_LINE_CONTENT });
    const kept = JSON.stringify([await h.db.messages.toArray(), await h.db.rooms.toArray(), await h.db.pendingOps.toArray()]);
    expect(kept).not.toContain("Ab3_-fGh1jKlMnOpQrStUw");
    expect(logged.join("\n")).not.toContain("Ab3_-fGh1jKlMnOpQrStUw");
  });

  it("shows its line in the chat list at once", async () => {
    matrix.isReady.mockReturnValue(false);
    await send();
    expect(await h.db.rooms.get(DEFAULT_ROOM_ID)).toMatchObject({
      lastMessageType: MessageType.system, lastMessagePreview: PAIRING_LINE_CONTENT, lastMessageSystemMeta: { template: PAIRING_REQUEST_TEMPLATE },
    });
  });

  it("is dropped with its line when its time is over, even before the first attempt", async () => {
    const clientId = await send(Date.now() - 1);
    await waitUntilOpGone(h.db, clientId);
    await waitTicks(5);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    expect(await row(clientId)).toBeUndefined();
    expect((await h.db.rooms.get(DEFAULT_ROOM_ID))?.lastMessageSystemMeta).toBeUndefined();
  });

  it("is not sent when the keys arrive after its time", async () => {
    let keysArrive = () => {};
    h.roomCrypto.ensureMembers.mockImplementation(() => new Promise<undefined>(resolve => { keysArrive = () => resolve(undefined); }));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const clientId = await send(now + 1_000);
    await vi.waitFor(() => expect(h.roomCrypto.ensureMembers).toHaveBeenCalled());
    clock.mockReturnValue(now + 1_001);
    keysArrive();
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    expect(await row(clientId)).toBeUndefined();
  });

  it("is not repeated after its time when the first attempt failed", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    matrix.sendEncryptedText.mockImplementation(async () => { clock.mockReturnValue(now + 5_000); throw networkFault("connection"); });
    const clientId = await send(now + 1_000);
    await waitUntilOpGone(h.db, clientId);
    await waitTicks(5);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("does not stay behind in an outbox that gave it up", async () => {
    const id = await seedOp(h.db, {
      status: "failed", clientId: "late", failedAt: Date.now() - 3_600_000,
      payload: { content: SECRET, expiresAt: Date.now() - 1, encryptedOnly: true },
    });
    const other = await seedOp(h.db, { status: "failed", clientId: "other", failedAt: Date.now() - 3_600_000 });
    await h.engine.retryAllFailed("online");
    expect(await h.db.pendingOps.get(id)).toBeUndefined();
    expect(await h.db.pendingOps.get(other)).toMatchObject({ status: "failed" });
  });

  it("waits for the keys even where the room would allow plain text", async () => {
    h.setCryptoPreset("publicPlaintext");
    const clientId = await send();
    await waitTicks(10);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    expect(await h.db.pendingOps.where("clientId").equals(clientId).count()).toBe(1);
  });

  it("changes nothing for other texts", async () => {
    h.setCryptoPreset("publicPlaintext");
    const local = await h.messages.createLocal({ roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "hi" });
    await h.engine.enqueue("send_message", DEFAULT_ROOM_ID, { content: "hi" }, local.clientId);
    await waitUntilOpGone(h.db, local.clientId);
    expect(matrix.sendEncryptedText.mock.calls[0][1]).toEqual({ msgtype: "m.text", body: "hi" });
  });
});
