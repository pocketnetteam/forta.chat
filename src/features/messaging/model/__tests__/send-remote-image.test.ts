// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import {
  createOutboundHarness, deferred, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, seedRoom, waitTicks,
  waitUntilOpGone, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { MessageStatus, MessageType } from "@/entities/chat/model/types";
import { useMessages } from "../use-messages";

let h: OutboundHarness;
const chat = vi.hoisted(() => ({ activeRoomId: "" }));
const matrix = vi.hoisted(() => ({
  ready: true,
  isReady: () => matrix.ready,
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  uploadContent: vi.fn(async () => "mxc://server/gif"),
}));
const { reportSendError, toast } = vi.hoisted(() => ({ reportSendError: vi.fn(), toast: vi.fn() }));
vi.mock("@/entities/chat", async () => ({
  ...await vi.importActual<typeof import("@/entities/chat/model/types")>("@/entities/chat/model/types"),
  useChatStore: () => chat,
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: DEFAULT_SENDER }) }));
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline: { value: true } }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("../use-file-download", () => ({}));
vi.mock("../send-error-bus", () => ({ reportSendError }));
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  isFileTooLargeError: () => false,
  getChatDb: () => ({ db: h.db, syncEngine: h.engine, messages: h.messages, rooms: h.rooms }),
}));

describe("a GIF or a sticker from another host", () => {
  let scope: ReturnType<typeof effectScope>;
  let messaging: ReturnType<typeof useMessages>;
  const fetchGif = vi.fn<() => Promise<Response>>();

  beforeEach(async () => {
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    chat.activeRoomId = DEFAULT_ROOM_ID;
    matrix.ready = true;
    matrix.uploadContent.mockClear();
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    reportSendError.mockClear();
    toast.mockClear();
    fetchGif.mockReset().mockImplementation(async () => new Response(new Blob(["gif"], { type: "image/gif" })));
    vi.stubGlobal("fetch", fetchGif);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:gif");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    scope = effectScope();
    messaging = scope.run(useMessages)!;
  });
  afterEach(async () => {
    vi.useRealTimers();
    scope.stop();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const sendGif = () => messaging.sendGif("https://gif.host/x.gif", { w: 220, h: 124, title: "funny cat" });
  const sent = () => matrix.sendEncryptedText.mock.calls.map(([room, content]) => `${room} ${content.msgtype}: ${content.body}`);
  const outboxEmpty = () => vi.waitFor(async () => {
    await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
    void h.engine.processQueue();
    expect(await h.db.pendingOps.count()).toBe(0);
  }, { timeout: 3000, interval: 10 });

  it("arrives as an image with its title and size", async () => {
    expect(await sendGif()).toBe(true);
    await outboxEmpty();
    expect(sent()).toEqual([`${DEFAULT_ROOM_ID} m.image: funny cat`]);
    expect(matrix.sendEncryptedText.mock.calls[0][1]).toMatchObject({
      url: "mxc://server/gif", info: { w: 220, h: 124, mimetype: "image/gif", size: 3 },
    });
    expect((await h.db.messages.toArray())[0]).toMatchObject({ content: "funny cat", type: MessageType.image, status: "synced" });
  });

  it("is never uploaded readable for everyone into a private chat whose keys are missing", async () => {
    h.setCryptoPreset("requiresEncryptionNoKeys");
    await sendGif();
    await vi.waitFor(async () => expect((await h.db.pendingOps.toArray())[0].lastAttemptAt).toBeGreaterThan(0));
    await waitTicks(20);
    expect(matrix.uploadContent).not.toHaveBeenCalled();
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
  });

  it("stays behind a text that was sent before it", async () => {
    h.setCryptoPreset("keysLoading");
    await messaging.sendMessage("look what I found:");
    await sendGif();
    await waitTicks(20);
    h.setCryptoPreset("publicPlaintext");
    await outboxEmpty();
    expect(sent()).toEqual([`${DEFAULT_ROOM_ID} m.text: look what I found:`, `${DEFAULT_ROOM_ID} m.image: funny cat`]);
  });

  it("waits in the outbox while the chat server is not reachable", async () => {
    matrix.ready = false;
    expect(await sendGif()).toBe(true);
    expect(await h.db.messages.count()).toBe(1);
    matrix.ready = true;
    await outboxEmpty();
    expect(sent()).toEqual([`${DEFAULT_ROOM_ID} m.image: funny cat`]);
  });

  it("goes to the chat of the tap although another one was opened during the download", async () => {
    const response = deferred<Response>();
    fetchGif.mockReturnValueOnce(response.promise);
    const sending = sendGif();
    chat.activeRoomId = "!other:server";
    response.resolve(new Response(new Blob(["gif"])));
    await sending;
    await outboxEmpty();
    expect(sent()).toEqual([`${DEFAULT_ROOM_ID} m.image: funny cat`]);
  });

  it.each<[string, () => Promise<Response>]>([
    ["its host is not reachable", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["it is gone", async () => new Response(null, { status: 404 })],
    ["its host does not answer", () => new Promise(() => {})],
  ])("says so when %s", async (_name, answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fetchGif.mockImplementationOnce(answer);
    const sending = sendGif();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await sending).toBe(false);
    expect(reportSendError).toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadFailed" }));
    expect(await h.db.messages.count()).toBe(0);
  });

  it("Retry on one that failed in an older build says that its file is gone", async () => {
    const old = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "GIF", type: MessageType.image,
      fileInfo: { name: "animation.gif", type: "image/gif", size: 3, url: "blob:dead" },
    });
    await h.db.messages.update(old.localId!, { status: "failed" });
    await messaging.retryMediaUpload({
      id: old.clientId, _key: old.clientId, roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "GIF", timestamp: 1,
      type: MessageType.image, status: MessageStatus.failed, fileInfo: old.fileInfo,
    });
    expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
    expect(await h.db.pendingOps.count()).toBe(0);
  });
});
