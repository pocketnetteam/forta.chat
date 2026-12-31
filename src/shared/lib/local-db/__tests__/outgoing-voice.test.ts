import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { MessageType } from "@/entities/chat/model/types";
import type { VoiceMp3 } from "@/shared/lib/voice-mp3";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, deferred, disposeSyncEngineHarness,
  kickOpDue, networkFault, seedRoom, sendTextViaQueue, waitUntilOpGone, type OutboundHarness,
} from "./sync-engine-test-helpers";

const matrix = {
  uploadContent: vi.fn<(blob: Blob) => Promise<string>>(),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const voiceToMp3 = vi.fn<(recording: Blob, limitMs: number, signal: AbortSignal) => Promise<VoiceMp3>>();
vi.mock("@/shared/lib/voice-mp3", () => ({
  VOICE_MIME: "audio/mpeg",
  canEncodeVoice: () => true,
  voiceToMp3: (...args: Parameters<typeof voiceToMp3>) => voiceToMp3(...args),
}));

const WEBM = "audio/webm;codecs=opus";
const WAVEFORM = [0, 512, 1024];
const mp3 = (): VoiceMp3 => ({
  mp3: new Blob(["mp3"], { type: "audio/mpeg" }), seconds: 10.98, decodeMs: 1, encodeMs: 1,
});

describe("outgoing voice messages", () => {
  let h: OutboundHarness;
  let name: string;
  beforeEach(async () => {
    matrix.uploadContent.mockReset().mockResolvedValue("mxc://server/voice");
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    voiceToMp3.mockReset().mockImplementation(async () => mp3());
    name = `outgoing-voice-${Math.random()}`;
    h = createOutboundHarness({ name, cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
  });
  afterEach(() => disposeSyncEngineHarness(h));

  /** The rows sendAudio writes. */
  async function voice(options: { mimeType?: string; seconds?: number; msgtype?: string; roomId?: string } = {}) {
    const { mimeType = WEBM, seconds = 11, msgtype = "m.audio", roomId = DEFAULT_ROOM_ID } = options;
    const localBlob = new Blob(["recorded"], { type: mimeType });
    const file = { fileName: "voice_1.webm", mimeType };
    const { size } = localBlob;
    const msg = await h.messages.createLocal({
      roomId, senderId: DEFAULT_SENDER, content: "Audio", type: MessageType.audio, uploadProgress: 0,
      localBlobUrl: "blob:local",
      fileInfo: { name: file.fileName, type: mimeType, size, url: "blob:local", duration: seconds, waveform: [0, 0.5, 1], isVoice: true },
    });
    const attachmentId = await h.db.attachments.add({ messageLocalId: msg.localId, ...file, size, localBlob, status: "local" });
    const id = await h.engine.enqueue("send_file", roomId, {
      ...file, msgtype, attachmentId, body: "Audio",
      eventInfo: { mimetype: mimeType, size, duration: seconds * 1000, waveform: WAVEFORM },
      eventExtras: { "org.matrix.msc3245.voice": {} }, forwardedFrom: { senderId: "author", senderName: "Author" },
    }, msg.clientId);
    return { clientId: msg.clientId, id, attachmentId };
  }
  const uploads = () => Promise.all(matrix.uploadContent.mock.calls.map(([blob]) => blob.text()));
  const sentInfo = (call = 0) => matrix.sendEncryptedText.mock.calls[call][1].info;
  const message = (clientId: string) => h.messages.getByClientId(clientId);
  const failedAttempts = (id: number, count: number) =>
    vi.waitFor(async () => expect(await h.db.pendingOps.get(id)).toMatchObject({ status: "pending", retries: count }));

  it("leave as MP3, and the event and the message say what is really sent", async () => {
    const { clientId, attachmentId } = await voice();
    await waitUntilOpGone(h.db, clientId);
    expect(await uploads()).toEqual(["mp3"]);
    expect(matrix.sendEncryptedText.mock.calls[0][1]).toEqual({
      msgtype: "m.audio", body: "Audio", url: "mxc://server/voice", "org.matrix.msc3245.voice": {},
      info: { mimetype: "audio/mpeg", size: 3, duration: 10_980, waveform: WAVEFORM },
      forwarded_from: { sender_id: "author", sender_name: "Author" },
    });
    expect((await message(clientId))?.fileInfo).toEqual({
      name: "voice_1.mp3", type: "audio/mpeg", size: 3, url: "mxc://server/voice", duration: 11,
      waveform: [0, 0.5, 1], isVoice: true,
    });
    expect(await h.db.attachments.get(attachmentId))
      .toMatchObject({ fileName: "voice_1.mp3", mimeType: "audio/mpeg", size: 3, status: "uploaded" });
  });

  it("leave as recorded when the conversion fails, which is not tried again for each upload", async () => {
    voiceToMp3.mockRejectedValue(new Error("Voice conversion timed out"));
    matrix.uploadContent.mockRejectedValueOnce(networkFault("abort"));
    const { clientId, id } = await voice();
    await failedAttempts(id, 1);
    await kickOpDue(h, clientId);
    await waitUntilOpGone(h.db, clientId);
    expect(voiceToMp3).toHaveBeenCalledOnce();
    expect(await uploads()).toEqual(["recorded", "recorded"]);
    expect(sentInfo()).toEqual({ mimetype: WEBM, size: 8, duration: 11_000, waveform: WAVEFORM });
    expect((await message(clientId))?.fileInfo).toMatchObject({ name: "voice_1.webm", type: WEBM, size: 8, duration: 11 });
  });

  it("leave as recorded at once when the phone has no room for the MP3", async () => {
    const update = h.db.attachments.update.bind(h.db.attachments);
    vi.spyOn(h.db.attachments, "update").mockImplementation(((id: number, change: { localBlob?: Blob }) =>
      change.localBlob ? Promise.reject(new DOMException("full", "QuotaExceededError")) : update(id, change)
    ) as typeof update);
    const { clientId } = await voice();
    await waitUntilOpGone(h.db, clientId);
    expect(voiceToMp3).toHaveBeenCalledOnce();
    expect(await uploads()).toEqual(["recorded"]);
    expect(sentInfo()).toMatchObject({ mimetype: WEBM, size: 8 });
    expect((await message(clientId))?.fileInfo).toMatchObject({ name: "voice_1.webm", type: WEBM, size: 8 });
  });

  it("are converted once, however often the upload or the event fails", async () => {
    matrix.uploadContent.mockRejectedValueOnce(networkFault("abort"));
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("abort"));
    const { clientId, id } = await voice();
    await failedAttempts(id, 1);
    await kickOpDue(h, clientId);
    await failedAttempts(id, 2);
    await kickOpDue(h, clientId);
    await waitUntilOpGone(h.db, clientId);
    expect(voiceToMp3).toHaveBeenCalledOnce();
    expect(await uploads()).toEqual(["mp3", "mp3"]);
    expect(sentInfo(1)).toMatchObject({ mimetype: "audio/mpeg", size: 3 });
  });

  it("survive an app that is closed during the conversion: it starts again, but not a third time", async () => {
    /** The process ends: nothing more is written. The next one finds the database as it was left. */
    const closeAndStart = async () => {
      const running = deferred<VoiceMp3>();
      voiceToMp3.mockReturnValueOnce(running.promise);
      const starts = voiceToMp3.mock.calls.length;
      h.engine.processQueue();
      await vi.waitFor(() => expect(voiceToMp3).toHaveBeenCalledTimes(starts + 1));
      h.engine.dispose();
      h.db.close();
      running.reject(new Error("gone"));
      h = createOutboundHarness({ name, cryptoPreset: "publicPlaintext" });
      await h.db.open();
      await h.engine.recoverStrandedOps();
    };
    h.engine.setOnline(false);
    const first = await voice();
    h.engine.setOnline(true);
    await closeAndStart();
    h.engine.processQueue();
    await waitUntilOpGone(h.db, first.clientId);
    expect(await uploads()).toEqual(["mp3"]);

    h.engine.setOnline(false);
    const second = await voice();
    h.engine.setOnline(true);
    await closeAndStart();
    await closeAndStart();
    h.engine.processQueue();
    await waitUntilOpGone(h.db, second.clientId);
    expect(await uploads()).toEqual(["mp3", "recorded"]);
    expect(sentInfo(1)).toMatchObject({ mimetype: WEBM, size: 8 });
  });

  it("stop being converted when the user cancels, and the next message leaves", async () => {
    voiceToMp3.mockImplementation((_recording, _limit, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")));
    }));
    const { clientId } = await voice();
    const next = await sendTextViaQueue(h, "next");
    await vi.waitFor(() => expect(voiceToMp3).toHaveBeenCalledOnce());
    await h.engine.cancelMediaUpload(clientId);
    await waitUntilOpGone(h.db, next.clientId);
    expect(matrix.uploadContent).not.toHaveBeenCalled();
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[2])).toEqual([next.clientId]);
  });

  it("are not uploaded when they were deleted during the conversion", async () => {
    const running = deferred<VoiceMp3>();
    voiceToMp3.mockReturnValueOnce(running.promise);
    const { clientId, id } = await voice();
    const next = await sendTextViaQueue(h, "next");
    await vi.waitFor(() => expect(voiceToMp3).toHaveBeenCalledOnce());
    await h.db.pendingOps.delete(id);
    running.resolve(mp3());
    await waitUntilOpGone(h.db, next.clientId);
    expect(matrix.uploadContent).not.toHaveBeenCalled();
    expect((await message(clientId))?.fileInfo).toMatchObject({ type: WEBM, size: 8 });
  });

  it("are converted one at a time when a recording is forwarded to several chats", async () => {
    let running = 0;
    let most = 0;
    voiceToMp3.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running--;
      return mp3();
    });
    const copies = await Promise.all(["!a", "!b", "!c"].map(roomId => voice({ roomId })));
    for (const { clientId } of copies) await waitUntilOpGone(h.db, clientId);
    expect(most).toBe(1);
    expect(await uploads()).toEqual(["mp3", "mp3", "mp3"]);
  });

  it("keep their place in the queue: the conversion does not use up the claim", async () => {
    let convertedAt = 0;
    voiceToMp3.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      convertedAt = Date.now();
      return mp3();
    });
    const upload = deferred<string>();
    matrix.uploadContent.mockReturnValueOnce(upload.promise);
    const { clientId, id } = await voice();
    await vi.waitFor(() => expect(matrix.uploadContent).toHaveBeenCalledOnce());
    expect((await h.db.pendingOps.get(id))?.lastAttemptAt).toBeGreaterThanOrEqual(convertedAt);
    upload.resolve("mxc://server/voice");
    await waitUntilOpGone(h.db, clientId);
  });

  it.each<[string, Parameters<typeof voice>[0] & object]>([
    ["an MP4 recording of an iPhone", { mimeType: "audio/mp4" }],
    ["a forwarded MP3", { mimeType: "audio/mpeg" }],
    ["a video circle", { mimeType: "video/webm", msgtype: "m.video" }],
    ["a sound file from the gallery", { msgtype: "m.file" }],
    ["a recording of more than a quarter of an hour", { seconds: 901 }],
  ])("%s is sent untouched", async (_what, options) => {
    const { clientId } = await voice(options);
    await waitUntilOpGone(h.db, clientId);
    expect(voiceToMp3).not.toHaveBeenCalled();
    expect(await uploads()).toEqual(["recorded"]);
    expect(sentInfo()).toMatchObject({ mimetype: options.mimeType ?? WEBM, size: 8 });
  });
});
