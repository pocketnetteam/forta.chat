// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { nextTick, reactive, ref } from "vue";
import type { PairingSession, PairingView } from "../model/pairing-session";

const ME = "PMyAddress123456789012345678901234";
const COMPUTER = "PComputer1234567890123456789012345";
const auth = reactive({ address: ME, matrixReady: true });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const names: Record<string, { name: string }> = { [ME]: { name: "Anna" }, [COMPUTER]: { name: "Office computer" } };
vi.mock("@/entities/user", () => ({
  useUserStore: () => ({ getUser: (address: string) => names[address] }),
  UserAvatar: { props: ["address"], template: "<i />" },
}));
const isOnline = ref(true);
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline }) }));
const account = ref("found");
vi.mock("../model/use-account-lookup", () => ({ useAccountLookup: () => account }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import PairingScreen from "./PairingScreen.vue";

let view: PairingView;
const confirm = vi.fn();
const repeat = vi.fn();
const open = (state: Partial<PairingView> = {}) => {
  view = reactive({
    computer: COMPUTER, phase: "confirm", failure: null, sentence: "", roomId: null,
    isComputerHere: false, waitsForKeys: false, isSlow: false, canRepeat: false, ...state,
  });
  const session = { view, confirm, repeat } as unknown as PairingSession;
  return mount(PairingScreen, { props: { session }, attachTo: document.body });
};
type Screen = ReturnType<typeof open>;
const button = (screen: Screen, text: string) => screen.findAll("button").find((b) => b.text() === text);
const spoken = (screen: Screen) => screen.get('p[role="status"].sr-only').text();

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  isOnline.value = true;
  account.value = "found";
  auth.matrixReady = true;
});

describe("the question", () => {
  it("shows both accounts and what Bastywin may do, and connects only on a tap", async () => {
    const screen = open();
    for (const text of [
      "Office computer", COMPUTER, "Anna", ME, "pairing.question", "pairing.readsChat", "pairing.noAccess", "pairing.replaces", "pairing.compare", "pairing.warning",
    ]) expect(screen.text()).toContain(text);
    expect(confirm).not.toHaveBeenCalled();
    await button(screen, "pairing.connect")!.trigger("click");
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("is a dialog that takes the focus and closes with Escape, the cross and Cancel", async () => {
    const screen = open();
    const dialog = screen.get('[role="dialog"]');
    expect(dialog.attributes("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.attributes("aria-labelledby")!)?.textContent).toBe("pairing.title");
    expect(document.activeElement).toBe(dialog.element);
    await dialog.trigger("keydown", { key: "Escape" });
    await screen.get('[aria-label="common.close"]').trigger("click");
    await button(screen, "common.cancel")!.trigger("click");
    expect(screen.emitted("back")).toHaveLength(3);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["offline", () => { isOnline.value = false; }, "pairing.noNetwork"],
    ["before the chat server answers", () => { auth.matrixReady = false; }, "pairing.chatServer"],
    ["without such an account", () => { account.value = "missing"; }, "pairing.accountMissing"],
    ["for a deleted account", () => { account.value = "deleted"; }, "pairing.accountDeleted"],
  ])("cannot be agreed to %s, and says why", async (_name, arrange, reason) => {
    arrange();
    const screen = open();
    expect(screen.text()).toContain(reason);
    expect(button(screen, "pairing.connect")!.attributes("disabled")).toBeDefined();
    isOnline.value = auth.matrixReady = true;
    account.value = "found";
    await nextTick();
    expect(button(screen, "pairing.connect")!.attributes("disabled")).toBeUndefined();
  });

  it("can be agreed to by the address when the name does not load", () => {
    account.value = "unavailable";
    const screen = open();
    expect(screen.text()).toContain("pairing.accountUnavailable");
    expect(button(screen, "pairing.connect")!.attributes("disabled")).toBeUndefined();
  });
});

describe("on the way", () => {
  it("shows the step it is at and what it waits for", async () => {
    const screen = open({ phase: "chat" });
    const current = () => screen.get('[aria-current="step"]').text();
    expect(current()).toBe("pairing.stepChat");
    Object.assign(view, { phase: "sending", waitsForKeys: true });
    await nextTick();
    expect(current()).toBe("pairing.stepCode");
    expect(screen.text()).toContain("pairing.hintKeys");
    expect(spoken(screen)).toBe("pairing.stepCode. pairing.hintKeys");
    isOnline.value = false;
    await nextTick();
    expect(screen.text()).toContain("pairing.hintOffline");
  });

  it("asks to click Allow and keeps showing who asks there", async () => {
    const screen = open({ phase: "waiting", isComputerHere: true, isSlow: true });
    expect(screen.get('[aria-current="step"]').text()).toBe("pairing.stepAllow");
    expect(screen.text()).toContain("pairing.hintAllow");
    expect(screen.text()).toContain("Anna");
    expect(screen.text()).toContain(ME);
    expect(screen.text()).not.toContain("pairing.failed");
    view.isComputerHere = false;
    await nextTick();
    expect(screen.text()).toContain("pairing.hintAbsent");
  });
});

describe("the end", () => {
  it("says Connected and opens the chat", async () => {
    const screen = open({ phase: "connected", roomId: "!pair:test" });
    expect(screen.text()).toContain("system.bastywinConnected");
    expect(spoken(screen)).toBe("system.bastywinConnected");
    await button(screen, "pairing.openChat")!.trigger("click");
    expect(screen.emitted("openChat")).toEqual([["!pair:test"]]);
  });

  it.each([
    ["expired", "pairing.failExpired"], ["late", "pairing.failLate"], ["refused", "pairing.failRefused"], ["used", "pairing.failUsed"],
    ["wrong", "pairing.failWrong"], ["other", "pairing.failOther"], ["left", "pairing.failLeft"], ["noAnswer", "pairing.failNoAnswer"],
  ] as const)("explains %s, with the computer's own words as text, and asks for a new code", async (failure, text) => {
    const screen = open({ phase: "failed", failure, sentence: "<b>Too $& late</b>" });
    expect(screen.text()).toContain(text);
    expect(screen.get("blockquote").text()).toContain("<b>Too $& late</b>");
    expect(screen.text()).toContain("pairing.newCode");
    expect(button(screen, "pairing.tryAgain")).toBeUndefined();
    expect(spoken(screen)).toContain(text);
    await button(screen, "pairing.scanNewCode")!.trigger("click");
    expect(screen.emitted("scan")).toHaveLength(1);
  });

  it("tries the same code again when that can help", async () => {
    const screen = open({ phase: "failed", failure: "notSent", canRepeat: true });
    expect(screen.text()).not.toContain("pairing.newCode");
    expect(button(screen, "pairing.scanNewCode")).toBeUndefined();
    await button(screen, "pairing.tryAgain")!.trigger("click");
    expect(repeat).toHaveBeenCalledTimes(1);
  });

  it("explains the own account without asking for a scan", () => {
    const screen = open({ phase: "failed", failure: "ownAccount" });
    expect(screen.text()).toContain("pairing.failOwnAccount");
    expect(screen.text()).not.toContain("pairing.newCode");
    expect(button(screen, "pairing.scanNewCode")).toBeUndefined();
    expect(screen.find("blockquote").exists()).toBe(false);
  });
});
