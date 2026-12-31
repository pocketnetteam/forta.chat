/**
 * The chat server, a proxy or Tor is out of reach while the device stays
 * "online": no connectivity change ever ends such an outage, only /sync shows it.
 * Whatever waits or failed meanwhile must go out afterwards, in order and once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, deferred, disposeSyncEngineHarness, injectSyncEcho,
  networkFault, pass, seedOp, seedRoom, sendTextViaQueue, useFakeClock, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { MessageType } from "@/entities/chat/model/types";
import { MediaUploadTimeoutError } from "../media-upload-deadline";

const MIN = 60_000;
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  uploadContent: vi.fn<() => Promise<string>>(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("SyncEngine — outage without a connectivity change", () => {
  let h: OutboundHarness;
  let isServerUp: boolean;

  beforeEach(async () => {
    for (const m of ["error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    useFakeClock();
    isServerUp = true;
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => {
      if (!isServerUp) throw networkFault("connection");
      return "$" + id;
    });
    matrix.uploadContent.mockReset().mockResolvedValue("mxc://server/file");
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    h.engine.setOnline(true);
    h.engine.noteSyncState("SYNCING");
    await pass(100, 10);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const statuses = async (ids: string[]) =>
    Promise.all(ids.map(async id => (await h.messages.getByClientId(id))?.status));
  const op = (clientId: string) => h.db.pendingOps.where("clientId").equals(clientId).first();
  /** Texts the server accepted, in order. */
  const delivered = async () => {
    const accepted = await Promise.all(matrix.sendEncryptedText.mock.results.map(r => Promise.resolve(r.value).then(() => true, () => false)));
    return matrix.sendEncryptedText.mock.calls.filter((_, i) => accepted[i]).map(call => call[1].body);
  };

  it.each([3 * MIN, 45 * MIN])("sends everything in order after %s ms, and only once", async (outage) => {
    isServerUp = false;
    h.engine.noteSyncState("RECONNECTING");
    const ids: string[] = [];
    for (const text of ["one", "two", "three"]) ids.push((await sendTextViaQueue(h, text)).clientId);
    await pass(outage, 5000);
    // Not given up: nothing but this one server is missing, so the order stays.
    expect(await statuses(ids)).toEqual(["pending", "pending", "pending"]);
    h.engine.noteSyncState("ERROR");

    isServerUp = true;
    h.engine.noteSyncState("CATCHUP"); // must not hide that /sync was down
    h.engine.noteSyncState("SYNCING");
    await pass(3000, 100);
    expect(await statuses(ids)).toEqual(["synced", "synced", "synced"]);
    expect(await delivered()).toEqual(["one", "two", "three"]);
  }, 30_000);

  it("takes back what was given up before /sync noticed the outage, ahead of later messages", async () => {
    isServerUp = false;
    const first = await sendTextViaQueue(h, "one");
    await pass(3 * MIN);
    expect(await statuses([first.clientId])).toEqual(["failed"]);

    h.engine.noteSyncState("RECONNECTING");
    await pass(5000);
    expect(await statuses([first.clientId])).toEqual(["pending"]);
    const second = await sendTextViaQueue(h, "two");
    await pass(30 * MIN, 5000); // by now too old to be re-armed as a failed message

    isServerUp = true;
    h.engine.noteSyncState("SYNCING");
    await pass(3000, 100);
    expect(await statuses([first.clientId, second.clientId])).toEqual(["synced", "synced"]);
    expect(await delivered()).toEqual(["one", "two"]);
  }, 30_000);

  it("a direct change from Wi-Fi to mobile data re-arms what failed on the old connection", async () => {
    isServerUp = false;
    const failed = await sendTextViaQueue(h, "one");
    await pass(3 * MIN);
    const waiting = await sendTextViaQueue(h, "two");
    await pass(15_000);
    expect(await statuses([failed.clientId, waiting.clientId])).toEqual(["failed", "pending"]);

    isServerUp = true;
    h.engine.setOnline(true, true);
    await pass(2000, 100);
    expect(await statuses([failed.clientId, waiting.clientId])).toEqual(["synced", "synced"]);
    expect(await delivered()).toEqual(["one", "two"]);
  });

  it("an answered /sync brings back a queue that was never told the device is online again", async () => {
    h.engine.setOnline(false);
    const { clientId } = await sendTextViaQueue(h, "one");
    await pass(3000);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    h.engine.noteSyncState("SYNCING", true); // replayed from the local store: proves nothing
    await pass(3000);
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();

    h.engine.noteSyncState("SYNCING");
    await pass(1000, 100);
    expect(await statuses([clientId])).toEqual(["synced"]);
  });

  it("several signals at once do not send a second copy beside an attempt in flight", async () => {
    const answer = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
    const { clientId } = await sendTextViaQueue(h, "one");
    await pass(1000, 100);
    for (let i = 0; i < 3; i++) {
      h.engine.noteSyncState("ERROR");
      h.engine.setOnline(false);
      h.engine.setOnline(true, true);
      h.engine.noteSyncState("SYNCING");
      await h.engine.retryAllFailed();
      await pass(500, 100);
    }
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
    answer.resolve("$1");
    await pass(1000, 100);
    expect(await statuses([clientId])).toEqual(["synced"]);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });

  it("does not repeat a failed send whose message has arrived after all", async () => {
    isServerUp = false;
    const { clientId } = await sendTextViaQueue(h, "one");
    await pass(3 * MIN);
    const attempts = matrix.sendEncryptedText.mock.calls.length;
    isServerUp = true;
    await injectSyncEcho(h, clientId); // the answer was lost, /sync delivers the event
    h.engine.noteSyncState("RECONNECTING");
    h.engine.noteSyncState("SYNCING");
    await pass(3000, 100);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(attempts);
    expect(await op(clientId)).toBeUndefined();
  });

  it("a message the server refuses is given up even during an outage, and then left to the user", async () => {
    const refusal = Object.assign(new Error("MatrixError: [403] not in the room"), { errcode: "M_FORBIDDEN", httpStatus: 403 });
    matrix.sendEncryptedText.mockRejectedValue(refusal);
    h.engine.noteSyncState("ERROR");
    const { clientId } = await sendTextViaQueue(h, "one");
    await pass(3 * MIN);
    expect(await statuses([clientId])).toEqual(["failed"]);

    const attempts = matrix.sendEncryptedText.mock.calls.length;
    h.engine.noteSyncState("SYNCING");
    await pass(MIN);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(attempts);

    matrix.sendEncryptedText.mockImplementation(async (_room, _content, id) => "$" + id);
    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId);
    await pass(1000, 100);
    expect(await statuses([clientId])).toEqual(["synced"]);
  });

  it("on a link that comes and goes, an upload that never gets through lets the text behind it go", async () => {
    matrix.uploadContent.mockImplementation(async () => { throw new MediaUploadTimeoutError("Media upload stalled for 60000ms"); });
    const msg = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "Audio", type: MessageType.audio,
    });
    const attachmentId = await h.db.attachments.add({
      messageLocalId: msg.localId, localBlob: new Blob(["data"]), status: "local", size: 4,
    });
    h.engine.noteSyncState("RECONNECTING");
    await h.engine.enqueue("send_file", DEFAULT_ROOM_ID, {
      fileName: "voice.webm", mimeType: "audio/webm", msgtype: "m.audio", attachmentId,
    }, msg.clientId);
    const text = await sendTextViaQueue(h, "text");
    // /sync recovers for a moment again and again, always before a second stall
    for (let i = 0; i < 6 && (await statuses([text.clientId]))[0] !== "synced"; i++) {
      h.engine.noteSyncState("SYNCING");
      await pass(5000);
      h.engine.noteSyncState("RECONNECTING");
      await pass(20_000);
    }
    expect(await statuses([text.clientId])).toEqual(["synced"]);
  });

  it("automatic repeats end ten minutes after the first failure, however often the network changes", async () => {
    isServerUp = false;
    const { clientId } = await sendTextViaQueue(h, "one");
    await pass(3 * MIN);
    for (let i = 0; i < 4; i++) {
      h.engine.setOnline(true, true);
      await pass(3 * MIN);
    }
    expect(await statuses([clientId])).toEqual(["failed"]);
    const attempts = matrix.sendEncryptedText.mock.calls.length;
    h.engine.setOnline(true, true);
    await pass(MIN);
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(attempts);

    isServerUp = true;
    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId);
    await pass(1000, 100);
    expect(await statuses([clientId])).toEqual(["synced"]);
  });

  it("never repeats by itself what could arrive twice", async () => {
    const id = await seedOp(h.db, { type: "send_poll", status: "failed", retries: 5, payload: { question: "?", options: [] } });
    h.engine.noteSyncState("ERROR");
    h.engine.noteSyncState("SYNCING");
    await pass(3000, 100);
    expect((await h.db.pendingOps.get(id))?.status).toBe("failed");
  });
});

describe("SyncEngine — edits across an outage", () => {
  let h: OutboundHarness;
  let isServerUp: boolean;

  beforeEach(async () => {
    for (const m of ["error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    useFakeClock();
    isServerUp = false;
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => {
      if (!isServerUp) throw networkFault("connection");
      return "$" + id;
    });
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    h.engine.setOnline(true);
    const msg = await h.messages.createLocal({ roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "Meet at 5" });
    await h.db.messages.update(msg.localId!, { eventId: "$m", status: "synced" });
    await h.messages.editLocal("$m", "Meet at 6");
    await h.engine.enqueue("edit_message", DEFAULT_ROOM_ID, { eventId: "$m", newContent: "Meet at 6" });
    // Given up: nothing in the chat shows it, and there is no Retry.
    await pass(12 * MIN);
    expect((await h.db.pendingOps.toCollection().first())?.status).toBe("failed");
    isServerUp = true;
    matrix.sendEncryptedText.mockClear();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const reconnect = async () => {
    h.engine.setOnline(false);
    h.engine.setOnline(true);
    await pass(3000, 100);
  };

  it("an edit reaches the others however late the connection returns", async () => {
    await reconnect();
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
    expect(await h.db.pendingOps.count()).toBe(0);
  });

  it("an old edit does not undo a newer one made on another device", async () => {
    await h.messages.editLocal("$m", "Meet at 7", Date.now()); // from /sync, with the server's time
    await reconnect();
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    expect(await h.db.pendingOps.count()).toBe(0);
  });

  it("the text of a message deleted meanwhile does not go out", async () => {
    await h.messages.softDelete("$m");
    await reconnect();
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
    expect(await h.db.pendingOps.count()).toBe(0);
  });
});
