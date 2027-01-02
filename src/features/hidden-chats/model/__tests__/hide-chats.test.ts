// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  hidden: [] as { id: string }[],
  toast: vi.fn(),
  closed: vi.fn(),
  cancelled: vi.fn(async (_options: { roomId: string }) => undefined),
  isAndroid: false,
  isTouch: true,
}));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ hiddenRooms: h.hidden }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/shared/lib/notifications/web-notifier", () => ({ closeNotifications: h.closed }));
vi.mock("@/shared/lib/push/push-data-plugin", () => ({ PushData: { cancelNotification: h.cancelled } }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
vi.mock("@/shared/lib/platform", () => ({
  get isAndroid() { return h.isAndroid; },
  isNative: false,
}));

import { bindHiddenChats, changeHiddenFolder, isHiddenChat } from "@/shared/lib/hidden-chats";
import { ANNA, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import { chatsToHide, hideNow, requestHide, showAgain } from "../hide-chats";

const said = (): string => h.toast.mock.lastCall![0];

beforeEach(() => {
  seedAccounts();
  bindHiddenChats(ANNA.address);
  vi.clearAllMocks();
  Object.assign(h, { hidden: [], isAndroid: false, isTouch: true });
  vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: h.isTouch }) as MediaQueryList);
});
afterEach(() => {
  chatsToHide.value = null;
  bindHiddenChats(null);
  vi.restoreAllMocks();
});

describe("hiding chats", () => {
  it("asks the first time without a PIN, and hides nothing before the answer", () => {
    requestHide(["!a:s", "!b:s"]);
    expect([chatsToHide.value, isHiddenChat("!a:s")]).toEqual([["!a:s", "!b:s"], false]);
    hideNow(chatsToHide.value!);
    expect([chatsToHide.value, isHiddenChat("!a:s"), isHiddenChat("!b:s")]).toEqual([null, true, true]);

    h.hidden = [{ id: "!a:s" }]; // decided once: no more questions
    requestHide(["!c:s"]);
    expect([chatsToHide.value, isHiddenChat("!c:s")]).toEqual([null, true]);
  });

  it("does not ask where there is a PIN", async () => {
    await seedWithPin();
    bindHiddenChats(ANNA.address);
    requestHide(["!a:s"]);
    expect([chatsToHide.value, isHiddenChat("!a:s")]).toEqual([null, true]);
  });

  it("takes the notifications with names away that are already there", async () => {
    hideNow(["!a:s", "!b:s"]);
    expect(h.closed).toHaveBeenCalledWith(["!a:s", "!b:s"]);
    expect(h.cancelled).not.toHaveBeenCalled();
    h.isAndroid = true;
    hideNow(["!c:s"]);
    await vi.waitFor(() => expect(h.cancelled.mock.calls).toEqual([[{ roomId: "!c:s" }]]));
  });

  it("says how to find them again, on a phone, with a mouse and with a secret code", () => {
    hideNow(["!a:s"]);
    expect(said()).toBe("hiddenChats.donePull");
    h.isTouch = false;
    hideNow(["!b:s"]);
    expect(said()).toBe("hiddenChats.doneScroll");
    changeHiddenFolder({ code: "*green7" });
    hideNow(["!c:s"]);
    expect(said()).toBe("hiddenChats.doneCode");
    expect(JSON.stringify(h.toast.mock.calls)).not.toContain("green7");
  });

  it("is undone", () => {
    hideNow(["!a:s", "!b:s"]);
    showAgain(["!a:s"]);
    expect([isHiddenChat("!a:s"), isHiddenChat("!b:s"), said()]).toEqual([false, true, "hiddenChats.shownAgain"]);
  });
});
