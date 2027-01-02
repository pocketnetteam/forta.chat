// @vitest-environment happy-dom
/**
 * A forward belongs to the chat that was picked for it. Its original has to be
 * downloaded first, which can take minutes: whatever the user does meanwhile, it
 * goes out once, to that chat, in the order of the taps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageType, type Message } from "@/entities/chat";
import { makeMsg } from "@/test-utils";
import EmojiPicker from "../EmojiPicker.vue";
import { mountComposer, settle, type ComposerHarness } from "./composer-test-helpers";

const SOURCE = "!source:server";
const ANNA = "!anna:server";
const BOSS = "!boss:server";

const fakes = vi.hoisted(() => {
  /** What left for the outbox, in order. */
  const sent: string[] = [];
  const toasts: string[] = [];
  /** Downloads that have not finished yet. */
  const downloads: ((isOk: boolean) => void)[] = [];
  /** Waits for a download, then sends unless it was cancelled meanwhile. */
  const afterDownload = (entry: string, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
    downloads.push((isOk) => {
      const isSent = isOk && !signal?.aborted;
      if (isSent) sent.push(entry);
      resolve(isSent);
    });
  });
  const senders = {
    sendMessage: vi.fn(async (text: string, _noPreview?: boolean, room = chat.store.activeRoomId) => { sent.push(`${room}: ${text}`); return true; }),
    sendReply: vi.fn(async (text: string) => { sent.push(`reply: ${text}`); return true; }),
    sendForward: vi.fn((body: string, _author: unknown, source: { fileInfo?: { name: string } } | undefined, room: string, limits?: { signal?: AbortSignal }) => {
      if (source?.fileInfo) return afterDownload(`${room}: [fwd] ${source.fileInfo.name}`, limits?.signal);
      sent.push(`${room}: [fwd] ${body}`);
      return Promise.resolve(true);
    }),
    forwardMessages: vi.fn(async (ids: string[], room: string, options?: { signal?: AbortSignal }) => {
      const isSent = await afterDownload(`${room}: [fwd] ${ids.join(" ")}`, options?.signal);
      return { succeeded: isSent ? ids.length : 0, failed: isSent ? 0 : ids.length };
    }),
    // A shared photo is converted before it is queued.
    sendImage: vi.fn((file: File, options?: { roomId?: string; signal?: AbortSignal }) => afterDownload(`${options?.roomId}: ${file.name}`, options?.signal)),
    sendFile: vi.fn(async () => true),
    sendAudio: vi.fn(), sendVideoCircle: vi.fn(), editMessage: vi.fn(), setTyping: vi.fn(),
    sendPoll: vi.fn(), sendGif: vi.fn(), sendRemoteImage: vi.fn(),
  };
  return { sent, toasts, downloads, senders };
});
const { sent, toasts, downloads, senders } = fakes;

vi.mock("../../model/use-messages", () => ({ useMessages: () => fakes.senders }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    isReady: () => true, getUserId: () => "@me:server", getRoom: () => null, getRooms: () => [],
    getRoomAccountData: () => null, getIgnoredMatrixUserIds: () => [], matrixId: (id: string) => id, isMe: () => false,
  }),
  MatrixClientService: vi.fn(),
  resetMatrixClientService: vi.fn(),
}));
vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(async () => {}), getCachedRooms: vi.fn(async () => []), cacheMessages: vi.fn(async () => {}),
  getCachedMessages: vi.fn(async () => []), getCacheTimestamp: vi.fn(async () => null),
}));
vi.mock("@/shared/lib/share-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/share-target")>()),
  readShareUriAsBlob: async () => new Blob(["x"], { type: "image/jpeg" }),
}));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: (text: string) => fakes.toasts.push(text) }) }));
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }),
  tRaw: (key: string) => key,
}));

const text = (content: string, id = "$text"): Message => makeMsg({ id, roomId: SOURCE, senderId: "peter", content });
const photo = (id = "$photo"): Message => makeMsg({
  id, roomId: SOURCE, senderId: "peter", content: "Image", type: MessageType.image,
  fileInfo: { name: "holiday.jpg", type: "image/jpeg", size: 1, url: "mxc://s/x" },
});

let chat: ComposerHarness;

/** Ends the oldest running download. */
const downloadEnds = async (isOk = true) => {
  downloads.shift()?.(isOk);
  await settle();
};
const downloadsEnd = async () => { while (downloads.length) await downloadEnds(); };

beforeEach(async () => {
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  localStorage.clear();
  sent.length = toasts.length = downloads.length = 0;
  chat = mountComposer({ [SOURCE]: "Source", [ANNA]: "Anna", [BOSS]: "Boss" });
  await chat.open(SOURCE);
});
afterEach(() => {
  chat.wrapper.unmount();
  vi.restoreAllMocks();
});

const forwardTo = async (name: string, ...messages: Message[]) => {
  if (messages.length === 1) chat.store.initForward(messages[0]);
  else chat.store.initBulkForward(messages);
  await settle();
  await chat.pick(name);
};

describe("a forward leaves once, for the chat that was picked", () => {
  it("shows that it is being sent, then closes the bar", async () => {
    await forwardTo("Anna", photo());
    expect(chat.store.activeRoomId).toBe(ANNA);
    expect(chat.bars()).toHaveLength(1);

    await chat.tapSend();
    expect(chat.bars()).toEqual(["forward.sending"]);
    await chat.tapSend(); // an impatient second tap

    await downloadsEnd();
    expect(chat.bars()).toEqual([]);
    expect(sent).toEqual([`${ANNA}: [fwd] holiday.jpg`]);
  });

  it.each([
    ["one photo", [photo()], "holiday.jpg"],
    ["several messages", [photo("$1"), photo("$2")], "$1 $2"],
  ])("%s: Back during the download, and the chat opened again", async (_case, messages, name) => {
    await forwardTo("Anna", ...messages);
    await chat.tapSend();
    await chat.open(null);
    await chat.open(ANNA);
    await chat.tapSend();
    await downloadsEnd();

    expect(chat.bars()).toEqual([]);
    await chat.type("hello");
    await chat.tapSend();
    await downloadsEnd();
    expect(sent).toEqual([`${ANNA}: [fwd] ${name}`, `${ANNA}: hello`]);
  });

  it("stays gone after messages were selected during the download", async () => {
    await forwardTo("Anna", photo());
    await chat.tapSend();
    chat.store.enterSelectionMode("$other");
    await settle();
    chat.store.exitSelectionMode();
    await settle();
    await downloadsEnd();
    expect(chat.bars()).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("leaves nothing in the first chat when another one is picked", async () => {
    await forwardTo("Anna", text("salary list"));
    await chat.tap("forward.changeChat");
    await chat.pick("Boss");
    await chat.tapSend();
    await chat.open(ANNA);
    expect(chat.bars()).toEqual([]);
    await chat.type("good morning");
    await chat.tapSend();
    expect(sent).toEqual([`${BOSS}: [fwd] salary list`, `${ANNA}: good morning`]);
  });

  it("waits in the composer when it goes to the chat it comes from", async () => {
    await forwardTo("Source", text("old message"));
    expect(chat.bars()).toHaveLength(1);
    await chat.tapSend();
    expect(sent).toEqual([`${SOURCE}: [fwd] old message`]);
  });

  it("is not offered to the next account", async () => {
    await forwardTo("Anna", text("private words"));
    const rooms = chat.store.rooms;
    await chat.open(null);
    chat.store.cleanup();
    chat.store.rooms = rooms;
    await chat.open(ANNA);
    expect(chat.bars()).toEqual([]);
  });
});

describe("a share from another app", () => {
  const share = async (...names: string[]) => {
    chat.store.initExternalShare({ files: names.map((name) => ({ name, mimeType: "image/jpeg", uri: `content://${name}` })) });
    await settle();
    await chat.pick("Anna");
  };

  it("does not wait to be sent again after Back", async () => {
    await share("a.jpg");
    await chat.tapSend();
    await chat.open(null);
    await downloadsEnd();
    await chat.open(ANNA);
    expect(chat.bars()).toEqual([]);
    expect(sent).toEqual([`${ANNA}: a.jpg`]);
  });

  it("keeps a file that failed for its own chat, not for the one that is open now", async () => {
    await share("a.jpg", "b.jpg");
    await chat.tapSend();
    await chat.open(BOSS);
    await downloadEnds();
    await downloadEnds(false);
    expect(chat.bars()).toEqual([]);

    await chat.open(ANNA);
    expect(chat.bars()).toHaveLength(1);
    await chat.tapSend();
    await downloadsEnd();
    expect(sent).toEqual([`${ANNA}: a.jpg`, `${ANNA}: b.jpg`]);
  });
});

describe("while the original of a forward is downloaded", () => {
  beforeEach(async () => {
    await forwardTo("Anna", photo());
    await chat.tapSend();
  });

  it("other chats send as usual", async () => {
    await chat.open(BOSS);
    await chat.type("I am late");
    await chat.tapSend();
    expect(sent).toEqual([`${BOSS}: I am late`]);
    expect(chat.field()).toBe("");
    await downloadsEnd();
    expect(sent.at(-1)).toBe(`${ANNA}: [fwd] holiday.jpg`);
  });

  it("the next text of the chat waits in the field and goes out after it", async () => {
    await chat.type("see the photo");
    await chat.tapSend();
    await chat.pressEnter();
    expect(sent).toEqual([]);
    expect(chat.field()).toBe("see the photo");
    expect(toasts).toEqual(["forward.waitOrCancel"]);

    await downloadsEnd();
    await chat.tapSend();
    expect(sent).toEqual([`${ANNA}: [fwd] holiday.jpg`, `${ANNA}: see the photo`]);
  });

  it("GIFs, stickers and files of the chat wait too, and the user is told", async () => {
    const picker = chat.wrapper.findComponent(EmojiPicker);
    picker.vm.$emit("select-gif", { gifUrl: "https://gif/x.gif", width: 1, height: 1, title: "x" });
    picker.vm.$emit("select-kitchen", "https://kitchen/x.png");
    await chat.wrapper.get('[title="message.attach"]').trigger("click");
    await settle();
    expect(senders.sendGif).not.toHaveBeenCalled();
    expect(senders.sendRemoteImage).not.toHaveBeenCalled();
    expect(toasts).toEqual(Array(3).fill("forward.waitOrCancel"));
  });

  it("an edit goes through: its message has its place already", async () => {
    chat.store.editingMessage = { id: "$mine", content: "at five" };
    await settle();
    await chat.type("at six");
    await chat.tapSend();
    expect(senders.editMessage).toHaveBeenCalledWith("$mine", "at six");
  });

  it("cancelling frees the chat at once, and a late download is not sent", async () => {
    await chat.cancelForward();
    expect(chat.bars()).toEqual([]);
    await chat.type("never mind");
    await chat.tapSend();
    await downloadsEnd();
    expect(sent).toEqual([`${ANNA}: never mind`]);
    expect(toasts).toEqual([]);
  });

  it("a failed download is announced, and the forward waits in its chat for another tap", async () => {
    await chat.open(BOSS);
    await downloadEnds(false);
    expect(toasts).toEqual(["forward.mediaFailed"]);
    expect(chat.bars()).toEqual([]);

    await chat.open(ANNA);
    expect(chat.bars()).toHaveLength(1);
    await chat.tapSend();
    await downloadsEnd();
    expect(sent).toEqual([`${ANNA}: [fwd] holiday.jpg`]);
  });
});

describe("what is typed next to a forward", () => {
  it("goes out first, as a message of its own, and once", async () => {
    await forwardTo("Anna", photo());
    await chat.type("look at this");
    await chat.tapSend();
    await downloadEnds(false); // the photo fails, the comment is out
    expect(chat.field()).toBe("");
    await chat.tapSend();
    await downloadsEnd();
    expect(sent).toEqual([`${ANNA}: look at this`, `${ANNA}: [fwd] holiday.jpg`]);
  });

  it("returns to the field, before what was typed since, when it cannot be saved", async () => {
    await forwardTo("Anna", photo());
    let fail = () => {};
    senders.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { fail = () => resolve(false); }));
    await chat.type("look at this");
    await chat.tapSend();
    await chat.type("are you there?");
    fail();
    await settle();
    expect(chat.field()).toBe("look at this\nare you there?");
    expect(chat.bars()).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("a reply is sent as a reply; the forward goes on waiting", async () => {
    await forwardTo("Anna", photo());
    chat.store.replyingTo = { id: "$question", senderId: "anna", content: "When?" };
    await settle();
    await chat.type("at five");
    await chat.tapSend();
    expect(sent).toEqual(["reply: at five"]);
    chat.store.replyingTo = null;
    await settle();
    expect(chat.bars()).toHaveLength(1);
  });
});
