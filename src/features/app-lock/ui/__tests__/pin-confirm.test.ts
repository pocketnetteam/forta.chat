// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({ platform: null as unknown as TestPlatform }));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});
vi.mock("@/entities/auth", async () => {
  const { currentVault } = await import("@/shared/lib/vault");
  return {
    useAuthStore: () => ({
      sessions: [1],
      forgetKeysWhileLocked: () => currentVault()?.veil(),
      resumeAfterUnlock: () => undefined,
    }),
  };
});
vi.mock("@/entities/call", () => ({ useCallStore: () => ({ isInCall: false, minimized: false, hasLiveCall: false }) }));

import { confirmPin, pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import { setCurrentVault } from "@/shared/lib/vault";
import { enterPin, lockNow, newVault } from "../../model/app-lock";
import AppLockLayer from "../AppLockLayer.vue";
import {
  MAIN_PIN,
  SEPARATE_PIN,
  WRONG_PIN,
  closePage,
  seedAccounts,
  seedWithPin,
} from "@/test-utils/locked-app";

enableAutoUnmount(afterEach);
let layer: VueWrapper;
const show = (): VueWrapper =>
  (layer = mount(AppLockLayer, { attachTo: document.body, global: { stubs: { teleport: true, transition: false } } }));
const dialog = () => layer.find('[data-testid="pin-confirm"]');
async function tap(pin: string): Promise<void> {
  for (const digit of pin) await dialog().find(`[data-testid="pin-key-${digit}"]`).trigger("click");
  await flushPromises();
}
/** What the answer is so far. */
function ask(since?: number): { answer: () => boolean | "open" } {
  let answer: boolean | "open" = "open";
  void confirmPin("Enter your PIN to open hidden chats", { since }).then((isRight) => { answer = isRight; });
  return { answer: () => answer };
}

beforeEach(async () => {
  setActivePinia(createPinia());
  localStorage.clear();
  await seedWithPin();
  h.platform.reset();
  localStorage.setItem("forta-chat:locale", JSON.stringify("en"));
});

describe("the PIN once more, in the middle of the app", () => {
  it("opens with the right one only", async () => {
    show();
    const { answer } = ask();
    await flushPromises();
    expect(dialog().text()).toContain("Enter your PIN to open hidden chats");
    await tap(WRONG_PIN);
    await vi.waitFor(() => expect(dialog().find('[role="alert"]').text()).toBe("Wrong PIN"));
    expect([answer(), h.platform.tries?.fails]).toEqual(["open", 1]); // counted like one on the lock screen
    await tap(MAIN_PIN);
    await vi.waitFor(() => expect(answer()).toBe(true));
    await flushPromises();
    expect(dialog().exists()).toBe(false);
  });

  it("makes whoever has tried too often wait", async () => {
    h.platform.tries = { fails: 5, at: h.platform.now, boot: 1 };
    show();
    const { answer } = ask();
    await flushPromises();
    await tap(MAIN_PIN);
    await vi.waitFor(() => expect(dialog().find('[role="alert"]').text()).toBe("Too many wrong entries. Try again in 0:30."));
    expect(answer()).toBe("open");
  });

  it("is a no when it is closed, when the app locks, and when something else is asked for", async () => {
    show();
    const closed = ask();
    await flushPromises();
    await layer.find("[data-modal-close]").trigger("click");
    await flushPromises();
    expect(closed.answer()).toBe(false);

    const replaced = ask();
    const locked = ask();
    await flushPromises();
    expect([replaced.answer(), locked.answer()]).toEqual([false, "open"]);
    lockNow();
    await flushPromises();
    expect([locked.answer(), pinPrompt.value, dialog().exists()]).toEqual([false, null, false]);
  });

  it("is a no when the lock goes with the last account", async () => {
    show();
    const { answer } = ask();
    await flushPromises();
    layer.unmount();
    await flushPromises();
    expect(answer()).toBe(false);
  });

  it("is not asked for again when it was entered after the moment that counts", async () => {
    show();
    const before = performance.now();
    lockNow();
    await enterPin(MAIN_PIN);
    expect(ask(before).answer()).toBe("open"); // answered in the next moment
    await flushPromises();
    expect(pinPrompt.value).toBeNull();
    const { answer } = ask(performance.now() + 1);
    await flushPromises();
    expect([answer(), dialog().exists()]).toEqual(["open", true]);
  });

  it("is the one the app was opened with, so that nobody learns of another", async () => {
    await seedWithPin({ separate: true });
    closePage();
    const vault = newVault();
    await vault.unlock(SEPARATE_PIN);
    setCurrentVault(vault);
    show();
    const { answer } = ask();
    await flushPromises();
    await tap(MAIN_PIN);
    await vi.waitFor(() => expect(dialog().find('[role="alert"]').text()).toBe("Wrong PIN"));
    await tap(SEPARATE_PIN);
    await vi.waitFor(() => expect(answer()).toBe(true));
  });

  it("is a yes at once where there is no PIN", async () => {
    seedAccounts();
    const { answer } = ask();
    await flushPromises();
    expect([answer(), pinPrompt.value]).toEqual([true, null]);
  });
});
