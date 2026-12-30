import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, disposeSyncEngineHarness, seedRoom,
  sendTextViaQueue, waitUntilOpGone, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { EventWriter } from "../event-writer";
import { UserRepository } from "../user-repository";
import { AUTO_RETRY_MAX_AGE_MS, DUPLICATE_TEXT_MIN_AGE_MS } from "../sync-engine";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  redactEvent: vi.fn(async () => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("outbox — no duplicates, no surprise sends", () => {
  let h: OutboundHarness;
  let writer: EventWriter;

  beforeEach(async () => {
    matrix.isReady.mockReset().mockReturnValue(true);
    matrix.redactEvent.mockClear();
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
  });
  afterEach(() => disposeSyncEngineHarness(h));

  const age = async (clientId: string, ms: number) => {
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ createdAt: Date.now() - ms });
  };
  const fail = async (clientId: string) => {
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "failed", retries: 5 });
    await h.db.messages.where("clientId").equals(clientId).modify({ status: "failed" });
  };
  const op = (clientId: string) => h.db.pendingOps.where("clientId").equals(clientId).first();

  it("a retyped text does not go out twice when the connection returns", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "are you there?");
    await age(clientId, DUPLICATE_TEXT_MIN_AGE_MS + 1_000);

    expect(await h.engine.resumeWaitingText(DEFAULT_ROOM_ID, "are you there?")).toBe(true);

    matrix.isReady.mockReturnValue(true);
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("lets a deliberate quick repeat and a different text through", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "ha");
    expect(await h.engine.resumeWaitingText(DEFAULT_ROOM_ID, "ha")).toBe(false);
    await age(clientId, 60_000);
    expect(await h.engine.resumeWaitingText(DEFAULT_ROOM_ID, "other")).toBe(false);
    expect(await h.engine.resumeWaitingText("!other:server", "ha")).toBe(false);
  });

  it("does not send an old failed message by itself, but Retry still works", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "old");
    await fail(clientId);
    await age(clientId, AUTO_RETRY_MAX_AGE_MS + 1_000);
    matrix.isReady.mockReturnValue(true);

    await h.engine.retryAllFailed();
    expect((await op(clientId))?.status).toBe("failed");

    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId);
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("re-arms a recent failed message", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "recent");
    await fail(clientId);
    matrix.isReady.mockReturnValue(true);
    await h.engine.retryAllFailed();
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("queues only the newest edit of a message", async () => {
    matrix.isReady.mockReturnValue(false);
    const edit = (text: string) => h.engine.enqueue("edit_message", DEFAULT_ROOM_ID, { eventId: "$m", newContent: text });
    const first = await edit("A");
    await h.db.pendingOps.update(first, { status: "failed" });
    await edit("B");
    const edits = await h.db.pendingOps.toArray();
    expect(edits.map(e => e.payload.newContent)).toEqual(["B"]);
  });

  it("a waiting message that is deleted never goes out", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "secret");
    // Picked up once and put back, so it is not being processed right now
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "pending", lastAttemptAt: expect.any(Number) }));
    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    expect(await op(clientId)).toBeUndefined();
    expect(await h.messages.getByClientId(clientId)).toBeUndefined();
  });

  it.each([true, false])("a message deleted just after it was picked up never goes out (for everyone: %s)", async (forEveryone) => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "secret");
    await vi.waitFor(async () => expect((await op(clientId))?.lastAttemptAt).toBeTypeOf("number"));
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "syncing" });
    expect(await writer.deleteUnsentMessage(clientId, forEveryone)).toBe(true);
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "pending", nextAttemptAt: 0 });

    matrix.isReady.mockReturnValue(true);
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
  });

  it("a message deleted for everyone while in flight is deleted on the server afterwards", async () => {
    let finish!: (id: string) => void;
    matrix.sendEncryptedText.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { clientId } = await sendTextViaQueue(h, "oops");
    await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalled());

    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    finish("$landed");
    await vi.waitFor(() => expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$landed"));
  });
});
