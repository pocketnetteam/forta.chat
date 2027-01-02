// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive } from "vue";

const h = vi.hoisted(() => ({
  auth: null as unknown as { address: string | null },
  chat: null as unknown as { activeRoomId: string | null; setActiveRoom(id: string | null): void },
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.chat }));

import { setAppLocked } from "@/shared/lib/app-lock";
import { notePinEntry, pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import {
  bindHiddenChats,
  hiddenFolderOpen,
  hideChats,
  mayOpenChat,
  setHiddenFolderOpen,
  unhideChats,
} from "@/shared/lib/hidden-chats";
import { ANNA, WORK, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import { openHiddenFolder, watchHiddenFolder } from "../open-folder";

let stop: () => void;
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await nextTick(); };
/** Somebody enters the PIN, or closes the question. */
const answer = async (isRight: boolean): Promise<void> => {
  pinPrompt.value!.answer(isRight);
  await settle();
};
const state = () => [hiddenFolderOpen.value, h.chat.activeRoomId];

beforeEach(async () => {
  await seedWithPin();
  h.auth = reactive({ address: ANNA.address });
  // What the chat store does before anything else.
  h.chat = reactive({
    activeRoomId: null as string | null,
    setActiveRoom(id: string | null): void {
      if (id && !mayOpenChat(id, () => h.chat.setActiveRoom(id))) return;
      h.chat.activeRoomId = id;
    },
  });
  bindHiddenChats(ANNA.address);
  hideChats(["!hidden:s", "!other:s"]);
  stop = watchHiddenFolder();
});
afterEach(() => {
  stop();
  pinPrompt.value?.answer(false);
  setHiddenFolderOpen(false);
  setAppLocked(false);
  bindHiddenChats(null);
});

describe("opening a hidden chat", () => {
  it("asks for the PIN, from wherever it is opened, and stays where it was without it", async () => {
    h.chat.setActiveRoom("!plain:s");
    h.chat.setActiveRoom("!hidden:s");
    expect(state()).toEqual([false, "!plain:s"]);
    await answer(false);
    expect(state()).toEqual([false, "!plain:s"]);

    h.chat.setActiveRoom("!hidden:s");
    await answer(true);
    expect(state()).toEqual([true, "!hidden:s"]);
    h.chat.setActiveRoom("!other:s"); // the folder is open: no second question
    expect([pinPrompt.value, ...state()]).toEqual([null, true, "!other:s"]);
  });

  it("goes to the chat tapped last when another one is tapped while the PIN is asked for", async () => {
    h.chat.setActiveRoom("!hidden:s");
    const asked = pinPrompt.value;
    h.chat.setActiveRoom("!other:s");
    expect(pinPrompt.value).toBe(asked);
    await answer(true);
    expect(state()).toEqual([true, "!other:s"]);
  });

  it("does not say why it asks when a chat was tapped: that would tell of the hidden chats", async () => {
    h.chat.setActiveRoom("!hidden:s");
    expect(pinPrompt.value!.title).toBe("Enter your PIN");
    await answer(false);
    void openHiddenFolder();
    expect(pinPrompt.value!.title).toBe("Enter your PIN to open hidden chats");
  });

  it("asks again after somebody has refused", async () => {
    void openHiddenFolder();
    await answer(false);
    void openHiddenFolder();
    await answer(true);
    expect(hiddenFolderOpen.value).toBe(true);
  });

  it("takes the PIN of the lock screen for a notification tapped before it, and for nothing else", async () => {
    const tappedAt = performance.now();
    notePinEntry();
    const open = vi.fn();
    void openHiddenFolder(open, { since: tappedAt });
    await settle();
    expect([open.mock.calls.length, hiddenFolderOpen.value, pinPrompt.value]).toEqual([1, true, null]);

    setHiddenFolderOpen(false);
    void openHiddenFolder(open);
    await settle();
    expect(pinPrompt.value).not.toBeNull();
    expect(open).toHaveBeenCalledOnce();
  });

  it("needs nothing where there is no PIN", async () => {
    seedAccounts();
    bindHiddenChats(ANNA.address);
    hideChats(["!hidden:s"]);
    h.chat.setActiveRoom("!hidden:s");
    await settle();
    expect(state()).toEqual([true, "!hidden:s"]);
  });
});

describe("the folder closes, and its chat with it", () => {
  beforeEach(async () => {
    h.chat.setActiveRoom("!hidden:s");
    await answer(true);
  });

  it("when the app locks", () => {
    setAppLocked(true);
    expect(state()).toEqual([false, null]);
  });

  it("when another account comes on the screen", () => {
    h.auth.address = WORK.address;
    expect(hiddenFolderOpen.value).toBe(false);
  });

  it("when an ordinary chat is opened, by a notification or by forwarding", async () => {
    h.chat.setActiveRoom("!plain:s");
    await settle();
    expect(state()).toEqual([false, "!plain:s"]);
  });

  it("but not when the open chat is unhidden: it stays, and so do the others", async () => {
    unhideChats(["!hidden:s"]);
    await settle();
    expect(state()).toEqual([true, "!hidden:s"]);
    setHiddenFolderOpen(false);
    expect(state()).toEqual([false, "!hidden:s"]); // an ordinary chat by now
  });

  it("and by itself after five minutes elsewhere, where no lock watches over it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const goAway = (minutes: number): void => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        if (hidden) vi.setSystemTime(Date.now() + minutes * 60_000);
      }
    };
    goAway(6);
    expect(hiddenFolderOpen.value).toBe(true); // with a PIN the lock measures the time (lock-watch.ts)
    seedAccounts();
    goAway(4);
    expect(hiddenFolderOpen.value).toBe(true);
    goAway(5);
    expect(hiddenFolderOpen.value).toBe(false);
    vi.useRealTimers();
  });
});

describe("an ordinary chat on the screen", () => {
  it("closes in the moment it is hidden", () => {
    h.chat.setActiveRoom("!plain:s");
    hideChats(["!plain:s"]);
    expect(state()).toEqual([false, null]);
  });
});
