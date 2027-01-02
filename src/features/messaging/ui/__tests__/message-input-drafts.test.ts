// @vitest-environment happy-dom
/** Unsent text stays in the field of the chat it was typed for. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountComposer, settle, type ComposerHarness } from "./composer-test-helpers";

const ANNA = "!anna:server";
const BOSS = "!boss:server";

const senders = vi.hoisted(() => Object.fromEntries(["sendMessage", "sendImage", "sendFile", "sendAudio",
  "sendVideoCircle", "sendPoll", "sendReply", "sendForward", "forwardMessages", "editMessage", "setTyping", "sendGif",
  "sendRemoteImage"].map((name) => [name, vi.fn()])));

vi.mock("../../model/use-messages", () => ({ useMessages: () => senders }));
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
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }),
  tRaw: (key: string) => key,
}));

let chat: ComposerHarness;
const draftTimerFires = () => new Promise((resolve) => setTimeout(resolve, 600));

beforeEach(async () => {
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  localStorage.clear();
  chat = mountComposer({ [ANNA]: "Anna", [BOSS]: "Boss" });
  await chat.open(ANNA);
});
afterEach(() => {
  chat.wrapper.unmount();
  vi.restoreAllMocks();
});

it("the last words are there after Back", async () => {
  await chat.type("see you at");
  await chat.open(null);
  await chat.open(ANNA);
  expect(chat.field()).toBe("see you at");
});

it.each([
  ["through the chat list", async () => { await chat.open(null); await chat.open(BOSS); }],
  ["directly", async () => { await chat.open(BOSS); }],
])("another chat opened %s right after typing does not get the text", async (_way, openBoss) => {
  await chat.type("see you at");
  await openBoss();
  await draftTimerFires();
  await chat.open(null);
  await chat.open(BOSS);
  expect(chat.field()).toBe("");
});

describe("a text that could not be sent", () => {
  /** Taps Send. Returns what makes the sending fail, some time later. */
  const send = async (text: string) => {
    let fail = () => {};
    senders.sendMessage.mockReturnValueOnce(new Promise((resolve) => { fail = () => resolve(false); }));
    await chat.type(text);
    await chat.tapSend();
    expect(chat.field()).toBe("");
    return async () => { fail(); await settle(); };
  };

  it("is back in the field, although the chat was left and opened again meanwhile", async () => {
    const itFails = await send("see you at five");
    await chat.open(null);
    await chat.open(ANNA);
    await chat.type("bring cake");
    await itFails();
    expect(chat.field()).toBe("see you at five\nbring cake");
    await chat.open(null);
    await chat.open(ANNA);
    expect(chat.field()).toBe("see you at five\nbring cake");
  });

  it("does not disturb an edit, and is in the field after it", async () => {
    const itFails = await send("see you at five");
    chat.store.editingMessage = { id: "$m", content: "Meet at 5" };
    await settle();
    await itFails();
    expect(chat.field()).toBe("Meet at 5");
    await chat.tapSend();
    expect(chat.field()).toBe("see you at five");
  });
});

it("the others are told that the typing has stopped after Back", async () => {
  await chat.type("see you at");
  await chat.open(null);
  expect(senders.setTyping).toHaveBeenLastCalledWith(false, ANNA);
});

describe("the text of an edit", () => {
  const startEdit = async () => {
    chat.store.editingMessage = { id: "$m", content: "Meet at 5" };
    await settle();
    expect(chat.field()).toBe("Meet at 5");
  };

  it.each([
    ["Back", async () => { await chat.open(null); await chat.open(ANNA); }],
    ["a look into another chat", async () => { await chat.open(BOSS); await chat.open(ANNA); }],
    ["selecting messages", async () => {
      chat.store.enterSelectionMode("$m");
      await settle();
      chat.store.exitSelectionMode();
      await settle();
    }],
  ])("does not wait to be sent again after %s", async (_what, leave) => {
    await startEdit();
    await draftTimerFires();
    await leave();
    expect(chat.field()).toBe("");
  });

  it("gives way to what was typed before, once it is sent or cancelled", async () => {
    await chat.type("by the way");
    await startEdit();
    await draftTimerFires();
    await chat.wrapper.get(".input-bar-grid--open button").trigger("click");
    await settle();
    expect(chat.field()).toBe("by the way");

    await startEdit();
    await chat.type("Meet at 6");
    await chat.tapSend();
    expect(senders.editMessage).toHaveBeenCalledWith("$m", "Meet at 6");
    expect(chat.field()).toBe("by the way");
  });
});
