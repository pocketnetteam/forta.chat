import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, deferred, disposeSyncEngineHarness, networkFault,
  seedRoom, sendTextViaQueue, waitTicks, waitUntilOpGone, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { EventWriter } from "../event-writer";
import { SyncEngine } from "../sync-engine";
import { UserRepository } from "../user-repository";
import { MessageType } from "@/entities/chat/model/types";
import type { LocalMessage } from "../schema";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  uploadContent: vi.fn(async () => "mxc://server/photo"),
  redactEvent: vi.fn<(room: string, id: string) => Promise<void>>(async () => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

/** Deleting a message whose earlier attempt may have reached the server: a
 *  deleted text must neither go out (again) nor stay with the recipient. */
describe("outbox — deleting a message that may have arrived", () => {
  let h: OutboundHarness;
  let writer: EventWriter;
  let restarted: SyncEngine | undefined;

  beforeEach(async () => {
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    matrix.isReady.mockReset().mockReturnValue(true);
    matrix.redactEvent.mockClear();
    matrix.sendEncryptedText.mockReset();
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
  });
  afterEach(async () => {
    restarted?.dispose();
    restarted = undefined;
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const op = (clientId: string) => h.db.pendingOps.where("clientId").equals(clientId).first();
  const shown = async () => (await h.messages.getMessages(DEFAULT_ROOM_ID)).map(m => m.softDeleted ? "deleted" : m.content);
  const redacted = () => matrix.redactEvent.mock.calls.map(call => call[1]);
  const sends = () => matrix.sendEncryptedText.mock.calls.length;

  const echoOf = (clientId: string, content: string, type = MessageType.text): LocalMessage => ({
    eventId: "$landed", clientId, roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, senderMatrixId: "@me:server",
    content, timestamp: Date.now(), type, status: "synced", version: 1, softDeleted: false,
  });
  /** The ways the server's copy reaches this device. */
  const routes: Record<string, (row: LocalMessage) => Promise<unknown>> = {
    "a live /sync": row => h.messages.rememberOwnEcho(row),
    "a stored event": row => h.db.transaction("rw", [h.db.messages, h.db.rooms], () => h.messages.upsertFromServer(row)),
    "the history": row => h.messages.bulkInsert([row]),
  };

  /** The first attempt ends without an answer. */
  const sendUnanswered = async (content: string) => {
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("timeout"));
    const { clientId } = await sendTextViaQueue(h, content);
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "pending", retries: 1 }));
    return clientId;
  };

  it.each(Object.keys(routes))("deletes the copy that %s brings after the answer was lost", async (route) => {
    const clientId = await sendUnanswered("secret");
    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    expect(await shown()).toEqual([]);

    await routes[route](echoOf(clientId, "secret"));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
    await routes[route](echoOf(clientId, "secret")); // the same event again
    await waitTicks(20);
    expect(redacted()).toEqual(["$landed"]);
    expect(await shown()).toEqual(["deleted"]);
    expect(sends()).toBe(1);
  });

  it("does not send a deleted text a second time to find out whether it had arrived", async () => {
    const clientId = await sendUnanswered("secret");
    matrix.sendEncryptedText.mockImplementation(async (_room, _content, id) => "$" + id);
    await writer.deleteUnsentMessage(clientId, true);
    await h.engine.retryAllFailed();
    await waitTicks(20);
    expect(sends()).toBe(1);
    expect(await h.db.pendingOps.count()).toBe(0);
  });

  it("never sends a text deleted while the keys of its chat were being fetched", async () => {
    const keys = deferred<void>();
    vi.spyOn(h.roomCrypto, "ensureMembers").mockReturnValueOnce(keys.promise);
    const { clientId } = await sendTextViaQueue(h, "secret");
    await vi.waitFor(() => expect(h.roomCrypto.ensureMembers).toHaveBeenCalledOnce());
    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    expect(await h.messages.getByClientId(clientId)).toBeUndefined(); // nothing to wait for
    keys.resolve();
    await sendTextViaQueue(h, "next");
    await vi.waitFor(() => expect(sends()).toBe(1));
    expect(matrix.sendEncryptedText.mock.calls[0][1].body).toBe("next");
  });

  it("drops a text deleted while its attempt was running, and deletes it when it turns up after all", async () => {
    const answer = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
    const { clientId } = await sendTextViaQueue(h, "secret");
    await vi.waitFor(() => expect(sends()).toBe(1));
    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    answer.reject(networkFault("timeout"));
    await waitUntilOpGone(h.db, clientId);
    expect(sends()).toBe(1);

    await routes["a live /sync"](echoOf(clientId, "secret"));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
  });

  const sendPhoto = async () => {
    const photo = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "p.jpg", type: MessageType.image, uploadProgress: 0,
    });
    const attachmentId = await h.db.attachments.add({ messageLocalId: photo.localId, status: "local", size: 1, localBlob: new Blob(["x"]) });
    await h.engine.enqueue("send_file", DEFAULT_ROOM_ID,
      { fileName: "p.jpg", mimeType: "image/jpeg", msgtype: "m.image", attachmentId }, photo.clientId);
    return photo.clientId;
  };

  it("deletes a photo that was taken back while its event was on the way", async () => {
    const answer = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
    const clientId = await sendPhoto();
    await vi.waitFor(() => expect(sends()).toBe(1));
    await writer.deleteUnsentMessage(clientId, true);
    await h.engine.cancelMediaUpload(clientId); // as use-messages does
    answer.reject(networkFault("timeout"));
    await waitTicks(20);
    await routes["a live /sync"](echoOf(clientId, "p.jpg", MessageType.image));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
  });

  it("deletes a photo whose upload was cancelled after its event had arrived", async () => {
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("timeout"));
    const clientId = await sendPhoto();
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "pending", retries: 1 }));
    await h.engine.cancelMediaUpload(clientId);
    await h.db.messages.where("clientId").equals(clientId).modify({ status: "cancelled" });
    expect(await shown()).toEqual(["p.jpg"]); // "cancelled" is shown for three seconds
    expect(await writer.deleteUnsentMessage(clientId, true)).toBe(true);
    expect(await shown()).toEqual([]);

    await routes["a live /sync"](echoOf(clientId, "p.jpg", MessageType.image));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
    expect(sends()).toBe(1);
  });

  it("keeps the deletion over a restart in the middle of the send", async () => {
    matrix.sendEncryptedText.mockReturnValue(new Promise(() => {})); // stored by the server, no answer yet
    const { clientId } = await sendTextViaQueue(h, "secret");
    await vi.waitFor(() => expect(sends()).toBe(1));
    await writer.deleteUnsentMessage(clientId, true);
    h.engine.dispose(); // the app is killed

    restarted = new SyncEngine(h.db as never, h.messages, h.rooms, h.getRoomCrypto as never, vi.fn());
    await restarted.recoverStrandedOps(await restarted.snapshotStrandedOpIds());
    await restarted.processQueue();
    await waitUntilOpGone(h.db, clientId);
    await routes["a live /sync"](echoOf(clientId, "secret"));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
    expect(sends()).toBe(1);
  });

  it("deletes a message that was found waiting after a restart and taken back then", async () => {
    matrix.sendEncryptedText.mockReturnValue(new Promise(() => {}));
    const { clientId } = await sendTextViaQueue(h, "secret");
    await vi.waitFor(() => expect(sends()).toBe(1));
    h.engine.dispose();
    matrix.isReady.mockReturnValue(false);

    restarted = new SyncEngine(h.db as never, h.messages, h.rooms, h.getRoomCrypto as never, vi.fn());
    await restarted.recoverStrandedOps(await restarted.snapshotStrandedOpIds());
    await writer.deleteUnsentMessage(clientId, true);
    matrix.isReady.mockReturnValue(true);
    await routes["a live /sync"](echoOf(clientId, "secret"));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
    expect(await shown()).toEqual(["deleted"]);
  });

  it("deleted only for the user: stays with the recipient and does not come back here", async () => {
    const clientId = await sendUnanswered("secret");
    await writer.deleteUnsentMessage(clientId, false);
    await routes["a live /sync"](echoOf(clientId, "secret"));
    await waitTicks(20);
    expect(await shown()).toEqual(["deleted"]);
    expect(redacted()).toEqual([]);
  });

  it("«Cancel» on a failed message covers a copy that did arrive", async () => {
    const clientId = await sendUnanswered("secret");
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "failed" });
    await h.db.messages.where("clientId").equals(clientId).modify({ status: "failed" });
    expect(await writer.discardFailedMessage(clientId)).toBe(true);
    expect(await shown()).toEqual([]);
    await routes["a live /sync"](echoOf(clientId, "secret"));
    await vi.waitFor(() => expect(redacted()).toEqual(["$landed"]));
  });

  it("takes the deleted text out of the chat list", async () => {
    await h.db.messages.add({ ...echoOf("srv_$old", "earlier"), eventId: "$old", timestamp: Date.now() - 1000 });
    const clientId = await sendUnanswered("secret");
    expect((await h.rooms.getRoom(DEFAULT_ROOM_ID))?.lastMessagePreview).toBe("secret");
    await writer.deleteUnsentMessage(clientId, true);
    expect((await h.rooms.getRoom(DEFAULT_ROOM_ID))?.lastMessagePreview).toBe("earlier");
  });
});
