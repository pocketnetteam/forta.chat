// @vitest-environment happy-dom
/**
 * What the recipient gets of a forward: the real composer, picker, use-messages
 * and outbox (on Dexie). Only the server and the download of the original are fakes.
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageType, type FileInfo, type Message } from "@/entities/chat";
import {
  createOutboundHarness, deferred, disposeSyncEngineHarness, pass, seedRoom, useFakeClock, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { makeMsg } from "@/test-utils";
import { mountComposer, settle, type ComposerHarness } from "./composer-test-helpers";

const SOURCE = "!source:server";
const ANNA = "!anna:server";

let h: OutboundHarness;
const server = vi.hoisted(() => ({ isReady: true, events: [] as { room: string; content: Record<string, unknown> }[] }));
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  download: vi.fn<(source: { senderId: string }, signal?: AbortSignal) => Promise<Blob>>(),
}));

vi.mock("@/entities/matrix", () => {
  const client = {
    isReady: () => server.isReady,
    sendEncryptedText: async (room: string, content: Record<string, unknown>, id: string) => {
      server.events.push({ room, content });
      return `$${id}`;
    },
    uploadContent: async () => "mxc://server/copy",
    setTyping: async () => {}, getUserId: () => "@me:server", getRoom: () => null, getRooms: () => [],
    getRoomAccountData: () => null, getIgnoredMatrixUserIds: () => [], matrixId: (id: string) => id, isMe: () => false,
  };
  return { getMatrixClientService: () => client, MatrixClientService: vi.fn(), resetMatrixClientService: vi.fn() };
});
vi.mock("@/shared/lib/local-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/local-db")>()),
  isChatDbReady: () => true,
  getChatDb: () => ({ db: h.db, messages: h.messages, rooms: h.rooms, syncEngine: h.engine }),
}));
vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(async () => {}), getCachedRooms: vi.fn(async () => []), cacheMessages: vi.fn(async () => {}),
  getCachedMessages: vi.fn(async () => []), getCacheTimestamp: vi.fn(async () => null),
}));
vi.mock("../../model/use-file-download", () => ({
  getDecryptedBlobForMessage: mocks.download, invalidateDownloadCache: vi.fn(),
}));
vi.mock("@/shared/lib/upload-image", async (importOriginal) => ({
  ...(await importOriginal<object>()), optimizeChatImage: async (file: File) => file,
}));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }),
  tRaw: (key: string) => key,
}));
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: vi.fn() }) }));

const text = (id: string, content: string, overrides: Partial<Message> = {}): Message =>
  makeMsg({ id, roomId: SOURCE, senderId: "peter", content, timestamp: Number(id.slice(1)), ...overrides });
const media = (id: string, type: MessageType, name: string, mime: string, info: Partial<FileInfo> = {}): Message =>
  text(id, name, { type, fileInfo: { name, type: mime, size: 4, url: "mxc://server/original", ...info } });
const photo = (id: string, caption?: string) => media(id, MessageType.image, `${id}.jpg`, "image/jpeg", caption ? { caption } : {});
const video = (id: string) => media(id, MessageType.video, "clip.mp4", "video/mp4");

let chat: ComposerHarness;

const forwardTo = async (name: string, ...messages: Message[]) => {
  if (messages.length === 1) chat.store.initForward(messages[0]);
  else chat.store.initBulkForward(messages);
  await settle();
  await chat.pick(name);
};
/** The chat server is reachable: everything in the outbox leaves. */
const deliver = async () => {
  server.isReady = true;
  await vi.waitFor(async () => {
    void h.engine.processQueue();
    await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
    expect(await h.db.pendingOps.count()).toBe(0);
  }, { timeout: 4000, interval: 20 });
};
/** [who it is attributed to] type: words or file name, as the other side gets them. */
const received = () => server.events.filter((e) => e.room === ANNA).map(({ content }) => {
  const from = content.forwarded_from as { sender_id: string } | undefined;
  const body = content.msgtype === "m.file" ? (JSON.parse(String(content.body)) as FileInfo).name : content.body;
  return `${from ? `[${from.sender_id}] ` : ""}${content.msgtype}: ${body}`;
});
const captions = () => server.events.map(({ content }) => (content.info as FileInfo | undefined)?.caption);
const isBarOpen = () => chat.bars().length > 0;

beforeEach(async () => {
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null;
    naturalWidth = 4;
    naturalHeight = 3;
    set src(_url: string) { queueMicrotask(() => this.onload?.()); }
  });
  localStorage.clear();
  server.isReady = true;
  server.events.length = 0;
  mocks.toast.mockClear();
  mocks.download.mockReset().mockImplementation(async () => new Blob(["data"]));
  h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
  await h.db.open();
  await seedRoom(h.db, { id: ANNA });
  chat = mountComposer({ [SOURCE]: "Source", [ANNA]: "Anna" });
  await chat.open(SOURCE);
});
afterEach(async () => {
  vi.useRealTimers();
  chat.wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await disposeSyncEngineHarness(h);
});

describe("what the recipient of a forward gets", () => {
  it("several messages sent without a connection, later and in order", async () => {
    server.isReady = false;
    await forwardTo("Anna", text("$2", "two"), photo("$3"), text("$1", "one"));
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    expect(mocks.toast).not.toHaveBeenCalled();
    await deliver();
    expect(received()).toEqual(["[peter] m.text: one", "[peter] m.text: two", "[peter] m.image: Image"]);
  });

  it.each([
    ["voice message", media("$1", MessageType.audio, "voice.m4a", "audio/mp4", { duration: 3 }), "m.audio: Audio"],
    ["document", media("$1", MessageType.file, "contract.pdf", "application/pdf"), "m.file: contract.pdf"],
    ["video", video("$1"), "m.file: clip.mp4"],
    ["photo", photo("$1"), "m.image: Image"],
  ])("the comment to a %s before it, as the user's own words", async (_kind, message, body) => {
    await forwardTo("Anna", message);
    await chat.type("please check by five");
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(received()).toEqual(["m.text: please check by five", `[peter] ${body}`]);
    expect(captions().filter(Boolean)).toEqual([]);
  });

  it.each([
    ["one photo", [photo("$1", "Our new house")], ["Our new house"]],
    ["several photos", [photo("$1", "Our new house"), photo("$2")], ["Our new house", undefined]],
  ])("the caption that belongs to a photo, and no other (%s)", async (_case, messages, expected) => {
    await forwardTo("Anna", ...messages);
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(captions()).toEqual(expected);
  });

  it("the voice message with its waveform", async () => {
    await forwardTo("Anna", media("$1", MessageType.audio, "voice.m4a", "audio/mp4", { duration: 3, waveform: [0.1, 0.9] }));
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(server.events.map(({ content }) => (content.info as FileInfo).waveform)).toEqual([[102, 922]]); // of 1024
  });

  it.each([
    ["one message", ["$1"]],
    ["several messages", ["$1", "$2"]],
  ])("the original author of a forward that is forwarded again (%s)", async (_case, ids) => {
    const forwardedFrom = { senderId: "olga", senderName: "Olga" };
    await forwardTo("Anna", ...ids.map((id) => ({ ...photo(id), forwardedFrom })));
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(received()).toEqual(ids.map(() => "[olga] m.image: Image"));
    // The file itself decrypts only with the key of who sent it here.
    expect(mocks.download.mock.calls.map(([source]) => source.senderId)).toEqual(ids.map(() => "peter"));
  });

  it("no author when the user hides the sender, also after selecting messages meanwhile", async () => {
    await forwardTo("Anna", text("$1", "secret source"));
    await chat.tap("forward.hideSender");
    chat.store.enterSelectionMode("$other");
    await settle();
    chat.store.exitSelectionMode();
    await settle();
    await chat.tapSend();
    await deliver();
    expect(received()).toEqual(["m.text: secret source"]);
  });

  it("the video before the text that was typed while it was still downloaded", async () => {
    const original = deferred<Blob>();
    mocks.download.mockReturnValueOnce(original.promise);
    await forwardTo("Anna", video("$1"));
    await chat.tapSend();
    await chat.type("did you see it?");
    await chat.tapSend();
    original.resolve(new Blob(["video"]));
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await chat.tapSend();
    await deliver();
    expect(received()).toEqual(["[peter] m.file: clip.mp4", "m.text: did you see it?"]);
  });
});

describe("a forward that does not get through", () => {
  it("is given back after five minutes of downloading, and a second tap sends it once", async () => {
    const original = deferred<Blob>();
    mocks.download.mockReturnValueOnce(original.promise);
    await forwardTo("Anna", video("$1"));
    useFakeClock();
    await chat.tapSend();
    await pass(5 * 60_000, 10_000);
    expect(mocks.toast).toHaveBeenCalledWith("forward.mediaFailed", "error", 5000);
    expect(mocks.download.mock.calls[0][1]?.aborted).toBe(true);
    vi.useRealTimers();

    await chat.tapSend();
    original.resolve(new Blob(["late"]));
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(received()).toEqual(["[peter] m.file: clip.mp4"]);
  });

  it("frees the chat after five minutes without any original, however many there are", async () => {
    mocks.download.mockImplementation(() => new Promise(() => {}));
    await forwardTo("Anna", photo("$1"), photo("$2"), photo("$3"), text("$4", "four"));
    useFakeClock();
    await chat.tapSend();
    await pass(5 * 60_000 + 20_000, 5_000);
    expect(mocks.toast).toHaveBeenCalledWith("forward.resultSummary", "error");
    await chat.type("sorry, no connection");
    await chat.tapSend();
    vi.useRealTimers();
    await deliver();
    expect(received()).toEqual(["[peter] m.text: four", "m.text: sorry, no connection"]);
  });

  it("keeps only what failed for the next tap", async () => {
    mocks.download.mockRejectedValueOnce(new Error("blocked"));
    await forwardTo("Anna", photo("$1"), text("$2", "two"));
    await chat.tapSend();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("forward.resultSummary", "error"));
    expect(isBarOpen()).toBe(true);
    await chat.tapSend();
    await vi.waitFor(() => expect(isBarOpen()).toBe(false));
    await deliver();
    expect(received()).toEqual(["[peter] m.text: two", "[peter] m.image: Image"]);
  });

  it("is not sent past the outbox when it cannot be saved, and leaves no bubble behind", async () => {
    vi.spyOn(h.engine, "enqueue").mockRejectedValue(new Error("QuotaExceededError"));
    await forwardTo("Anna", text("$1", "one"), text("$2", "two"));
    await chat.tapSend();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("forward.sendFailed", "error"));
    expect(server.events).toEqual([]);
    expect(await h.db.messages.count()).toBe(0);
    expect(isBarOpen()).toBe(true);
  });

  it("is saved together with its job, so that closing the app never leaves one without the other", async () => {
    const isInTransaction: boolean[] = [];
    const enqueue = h.engine.enqueue.bind(h.engine);
    vi.spyOn(h.engine, "enqueue").mockImplementation((...args) => {
      isInTransaction.push(!!Dexie.currentTransaction);
      return enqueue(...args);
    });
    await forwardTo("Anna", text("$1", "one"), text("$2", "two"));
    await chat.tapSend();
    await deliver();
    expect(isInTransaction).toEqual([true, true]);
  });

  it.each([
    ["a video", [video("$1")]],
    ["several messages", [video("$1"), text("$2", "private words")]],
  ])("%s: the next account neither sends nor keeps it", async (_case, messages) => {
    const original = deferred<Blob>();
    mocks.download.mockReturnValueOnce(original.promise);
    await forwardTo("Anna", ...messages);
    await chat.type("");
    await chat.tapSend();

    const first = h;
    chat.store.cleanup();
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db, { id: ANNA });
    original.resolve(new Blob(["video"]));
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await disposeSyncEngineHarness(first);

    expect(server.events).toEqual([]);
    expect([await h.db.messages.count(), await h.db.pendingOps.count()]).toEqual([0, 0]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
