import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { MessageType } from "@/entities/chat/model/types";
import { MISSING_ATTACHMENT_ERROR } from "../upload-error";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, deferred,
  disposeSyncEngineHarness, kickOpDue, networkFault, seedRoom, sendTextViaQueue,
  waitUntilMessageStatus, waitUntilOpGone, waitUntilOpStatus, type OutboundHarness,
} from "./sync-engine-test-helpers";

const matrix = {
  uploadContent: vi.fn<(blob: Blob, progress: (p: { loaded: number; total: number }) => void,
    signal: AbortSignal) => Promise<string>>(),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};

vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("SyncEngine — interrupted voice sends", () => {
  let h: OutboundHarness;
  beforeEach(async () => {
    matrix.uploadContent.mockReset().mockResolvedValue("mxc://server/voice");
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await disposeSyncEngineHarness(h);
  });

  async function voice(maxRetries = 5, missing = false) {
    const url = "blob:expired-after-reload";
    const msg = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "Audio",
      type: MessageType.audio, uploadProgress: 0, localBlobUrl: url,
      fileInfo: { url, name: "voice.webm", type: "audio/webm", size: 4, duration: 15 },
    });
    const attachmentId = await h.db.attachments.add({
      messageLocalId: msg.localId, localBlob: missing ? undefined : new Blob(["data"]), status: "local", size: 4,
    });
    const id = await h.engine.enqueue("send_file", msg.roomId, {
      fileName: "voice.webm", mimeType: "audio/webm", msgtype: "m.audio", attachmentId,
      body: "Audio", eventInfo: { duration: 15_000 }, eventExtras: { "org.matrix.msc3245.voice": {} },
    }, msg.clientId, maxRetries);
    return { clientId: msg.clientId, id };
  }

  it.each(["upload", "event"])("retries a transport abort during %s and drains voice → text → voice in order", async phase => {
    if (phase === "upload") matrix.uploadContent.mockRejectedValueOnce(networkFault("abort"));
    else matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("abort"));
    const first = await voice();
    const text = await sendTextViaQueue(h, "next");
    const last = await voice();
    await vi.waitFor(async () => expect((await h.db.pendingOps.get(first.id))?.retries).toBe(1));
    const op = await waitUntilOpStatus(h.db, first.clientId, "pending");
    expect(op.retries).toBe(1);
    expect((await h.messages.getByClientId(text.clientId))?.status).toBe("pending");
    await kickOpDue(h, first.clientId);
    await waitUntilOpGone(h.db, last.clientId);
    expect(matrix.sendEncryptedText.mock.calls.slice(-3).map(call => call[2]))
      .toEqual([first.clientId, text.clientId, last.clientId]);
    expect(matrix.uploadContent).toHaveBeenCalledTimes(phase === "upload" ? 3 : 2);
    expect(await h.db.pendingOps.count()).toBe(0);
    expect((await h.db.messages.toArray()).map(m => m.status)).toEqual(["synced", "synced", "synced"]);
  });

  it("on exhaustion releases the room and keeps the failed voice retryable", async () => {
    matrix.uploadContent.mockRejectedValueOnce(networkFault("abort"));
    const first = await voice(1);
    const next = await sendTextViaQueue(h, "next");
    await waitUntilOpGone(h.db, next.clientId);
    expect(await h.messages.getByClientId(first.clientId)).toMatchObject({
      status: "failed", sendError: expect.stringContaining("AbortError"),
    });
    await h.engine.retryOperation(first.id);
    await waitUntilOpGone(h.db, first.clientId);
    expect(matrix.sendEncryptedText).toHaveBeenLastCalledWith(DEFAULT_ROOM_ID,
      expect.objectContaining({ msgtype: "m.audio", "org.matrix.msc3245.voice": {}, info: { duration: 15_000 } }),
      first.clientId);
  });

  it("reconnect restores an actionable pending bubble and a second retry cannot reclaim the live upload", async () => {
    const retry = deferred<string>();
    matrix.uploadContent.mockRejectedValueOnce(networkFault("abort")).mockReturnValueOnce(retry.promise);
    const first = await voice(1);
    await waitUntilMessageStatus(h.db, first.clientId, "failed");
    await h.engine.retryAllFailed();
    await vi.waitFor(() => expect(matrix.uploadContent).toHaveBeenCalledTimes(2));
    await h.engine.retryOperation(first.id);
    expect(await h.db.pendingOps.get(first.id)).toMatchObject({ status: "syncing" });
    const msg = await h.messages.getByClientId(first.clientId);
    expect(msg).toMatchObject({ status: "pending", uploadProgress: 0 });
    expect(msg?.sendError).toBeUndefined();
    retry.resolve("mxc://server/voice");
    await waitUntilOpGone(h.db, first.clientId);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("does not requeue an attachment missing from storage on every reconnect", async () => {
    const first = await voice(5, true);
    const next = await sendTextViaQueue(h, "next");
    await waitUntilOpGone(h.db, next.clientId);
    await h.engine.retryAllFailed();
    expect(await h.db.pendingOps.get(first.id)).toMatchObject({
      status: "failed", retries: 1, errorMessage: MISSING_ATTACHMENT_ERROR,
    });
    expect(matrix.uploadContent).not.toHaveBeenCalled();
  });

  it("Cancel releases the next send even if the native upload ignores its signal", async () => {
    const upload = deferred<string>();
    matrix.uploadContent.mockReturnValueOnce(upload.promise);
    const first = await voice();
    const next = await sendTextViaQueue(h, "next");
    await vi.waitFor(() => expect(matrix.uploadContent).toHaveBeenCalledOnce());
    await h.engine.cancelMediaUpload(first.clientId);
    await waitUntilOpGone(h.db, next.clientId);
    expect(matrix.uploadContent.mock.calls[0][2].aborted).toBe(true);
    upload.resolve("mxc://server/late");
    expect(await h.db.pendingOps.count()).toBe(0);
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[2])).toEqual([next.clientId]);
  });

  it("a silent voice POST gets a fresh connection, then releases the next message", async () => {
    // Keep setImmediate real for fake-indexeddb.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    matrix.uploadContent.mockImplementation(() => new Promise(() => {}));
    const first = await voice();
    const next = await sendTextViaQueue(h, "next");
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if ((await h.messages.getByClientId(next.clientId))?.status === "synced") break;
    }
    expect(matrix.uploadContent).toHaveBeenCalledTimes(2);
    expect(matrix.uploadContent.mock.calls.every(call => call[2].aborted)).toBe(true);
    expect(await h.messages.getByClientId(first.clientId)).toMatchObject({
      status: "failed", sendError: expect.stringContaining("Media upload stalled"),
    });
    expect((await h.messages.getByClientId(next.clientId))?.status).toBe("synced");
  });

  it("uses one SDK wait budget across hard retries and frees the text behind the voice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    matrix.sendEncryptedText.mockImplementation(async (_room, content, id) => {
      if (content.msgtype === "m.audio") throw Object.assign(new Error("still sending"), { name: "SendInFlightError" });
      return "$" + id;
    });
    const first = await voice();
    const next = await sendTextViaQueue(h, "next");
    for (let i = 0; i < 300; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if ((await h.messages.getByClientId(next.clientId))?.status === "synced") break;
    }
    expect((await h.messages.getByClientId(first.clientId))?.status).toBe("failed");
    expect((await h.messages.getByClientId(next.clientId))?.status).toBe("synced");
    expect(matrix.uploadContent).toHaveBeenCalledOnce();
  });

  it("finishes a voice acknowledged by sync when the PUT response is lost", async () => {
    const sent = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(sent.promise);
    const first = await voice();
    const next = await sendTextViaQueue(h, "next");
    await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalledOnce());
    await h.messages.rememberOwnEcho({
      clientId: first.clientId, roomId: DEFAULT_ROOM_ID, eventId: "$voice",
      senderId: DEFAULT_SENDER, senderMatrixId: "@me:server",
    });
    sent.reject(new Error("response truncated"));
    await waitUntilOpGone(h.db, next.clientId);
    expect(await h.messages.getByClientId(first.clientId)).toMatchObject({
      eventId: "$voice", status: "synced", fileInfo: { url: "mxc://server/voice", duration: 15 },
    });
    expect((await h.messages.getByClientId(first.clientId))?.localBlobUrl).toBeUndefined();
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(2);
  });

  it.each(["syncing", "failed"] as const)("recovers a confirmed voice left %s at shutdown without resending", async status => {
    h.engine.setOnline(false);
    const first = await voice();
    await h.db.pendingOps.update(first.id, { status });
    const msg = await h.messages.getByClientId(first.clientId);
    await h.db.attachments.where("messageLocalId").equals(msg!.localId!).modify({
      status: "uploaded", remoteUrl: "mxc://server/voice",
    });
    await h.db.messages.update(msg!.localId!, { eventId: "$confirmed" });
    if (status === "syncing") await h.engine.recoverStrandedOps();
    else await h.engine.retryAllFailed();
    expect(await h.db.pendingOps.count()).toBe(0);
    expect(await h.messages.getByClientId(first.clientId)).toMatchObject({
      eventId: "$confirmed", status: "synced", fileInfo: { url: "mxc://server/voice" },
    });
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
  });

  it("a stalled room lookup is tried again: voice and text leave in order, the late lookup starts nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const stalled = deferred<void>();
    h.roomCrypto.ensureMembers.mockReturnValueOnce(stalled.promise);
    const first = await voice(1);
    const next = await sendTextViaQueue(h, "next");
    for (let i = 0; i < 180; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if ((await h.messages.getByClientId(next.clientId))?.status === "synced") break;
    }
    expect((await h.messages.getByClientId(first.clientId))?.status).toBe("synced");
    expect((await h.messages.getByClientId(next.clientId))?.status).toBe("synced");
    stalled.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(matrix.uploadContent).toHaveBeenCalledTimes(1);
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[2])).toEqual([first.clientId, next.clientId]);
  });
});
