// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive, type Component } from "vue";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  auth: null as unknown as { sessions: unknown[]; activeAddress: string | null },
  call: null as unknown as { isInCall: boolean; minimized: boolean; hasLiveCall: boolean },
  minimized: vi.fn(async () => undefined),
  back: null as unknown as { priority: number; handler: () => boolean },
}));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});
vi.mock("@/entities/auth", async () => {
  const { currentVault } = await import("@/shared/lib/vault");
  return {
    useAuthStore: () => Object.assign(h.auth, {
      forgetKeysWhileLocked: () => currentVault()?.veil(),
      resumeAfterUnlock: () => undefined,
      syncSessionsFromStorage: () => undefined,
    }),
  };
});
vi.mock("@/entities/call", () => ({ useCallStore: () => h.call }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ rooms: [] }) }));
vi.mock("@capacitor/app", () => ({ App: { minimizeApp: h.minimized } }));
vi.mock("@/shared/lib/composables/use-android-back-handler", () => ({
  useAndroidBackHandler: (_id: string, priority: number, handler: () => boolean) => { h.back = { priority, handler }; },
}));

import { isAppLocked } from "@/shared/lib/app-lock";
import { currentVault, isVaultOn } from "@/shared/lib/vault";
import { newVault, lockNow, startLocked } from "../../model/app-lock";
import AppLockLayer from "../AppLockLayer.vue";
import LockScreen from "../LockScreen.vue";
import { ANNA, MAIN_PIN, WRONG_PIN, closePage, isHidden, seedWithPin, stubReload } from "@/test-utils/locked-app";

enableAutoUnmount(afterEach);
const byId = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);
const show = async (component: Component): Promise<VueWrapper> => {
  const wrapper = mount(component, { attachTo: document.body, global: { stubs: { teleport: true } } });
  await flushPromises();
  return wrapper;
};
async function tap(wrapper: VueWrapper, pin: string): Promise<void> {
  for (const digit of pin) await byId(wrapper, `pin-key-${digit}`).trigger("click");
}
/** The page starts: the vault is there, nothing is open. */
async function closed(): Promise<void> {
  closePage();
  const { setCurrentVault } = await import("@/shared/lib/vault");
  setCurrentVault(newVault());
}

beforeEach(async () => {
  setActivePinia(createPinia());
  h.call = reactive({ isInCall: false, minimized: false, hasLiveCall: false });
  h.auth = reactive({ sessions: [1], activeAddress: (await seedWithPin()).active() });
  h.platform.reset();
  h.minimized.mockClear();
  localStorage.setItem("forta-chat:locale", JSON.stringify("en"));
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the lock screen", () => {
  it("opens with the sixth digit, and neither shows nor tells the digits", async () => {
    await closed();
    const screen = await show(LockScreen);
    await tap(screen, MAIN_PIN.slice(0, 5));
    expect(screen.find('[role="status"]').text()).toBe("Digits entered: 5 of 6");
    expect(screen.text().replace(/[\s\d]*Forgot.*/, "")).not.toContain(MAIN_PIN.slice(0, 5));
    expect(screen.emitted("opened")).toBeUndefined();
    await tap(screen, MAIN_PIN[5]);
    await vi.waitFor(() => expect(screen.emitted("opened")).toHaveLength(1));
    expect(currentVault()!.accounts()[0].privateKey).toBe(ANNA.privateKey);
  });

  it("says that a PIN is wrong, starts from an empty entry, and takes a keyboard as well", async () => {
    await closed();
    const screen = await show(LockScreen);
    await tap(screen, WRONG_PIN);
    await vi.waitFor(() => expect(screen.find('[role="alert"]').text()).toBe("Wrong PIN"));
    expect(screen.find('[role="status"]').text()).toBe("Digits entered: 0 of 6");
    for (const key of ["9", "Backspace", ...MAIN_PIN]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
    }
    await vi.waitFor(() => expect(screen.emitted("opened")).toHaveLength(1));
  });

  it("takes nothing while it has to wait, and shows for how long", async () => {
    await closed();
    h.platform.tries = { fails: 5, at: h.platform.now, boot: 1 };
    const screen = await show(LockScreen);
    expect(byId(screen, "pin-message").text()).toBe("Too many wrong entries. Try again in 0:30.");
    await tap(screen, MAIN_PIN);
    expect(byId(screen, "pin-key-1").attributes("disabled")).toBeDefined();
    expect(currentVault()!.state).toBe("locked");
  });

  it("shows a field for a PIN with letters, and follows a change made in another tab", async () => {
    await seedWithPin().then((vault) => vault.changePin(MAIN_PIN, "correct horse"));
    await closed();
    const reload = stubReload();
    const screen = await show(LockScreen);
    expect(byId(screen, "pin-key-1").exists()).toBe(false);
    await byId(screen, "pin-field").setValue("correct horse");
    await screen.find("form").trigger("submit");
    await vi.waitFor(() => expect(screen.emitted("opened")).toHaveLength(1));

    const file = JSON.parse(localStorage.getItem("forta-chat:vault")!) as { pin: string };
    localStorage.setItem("forta-chat:vault", JSON.stringify({ ...file, pin: "digits6" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "forta-chat:vault" }));
    await flushPromises();
    expect(byId(screen, "pin-key-1").exists()).toBe(true);
    localStorage.removeItem("forta-chat:vault");
    window.dispatchEvent(new StorageEvent("storage", { key: "forta-chat:vault" }));
    expect(reload).toHaveBeenCalledOnce(); // no PIN any more: a normal start
  });

  it("explains the way out of a forgotten PIN and erases only after a second yes", async () => {
    await closed();
    const screen = await show(LockScreen);
    await byId(screen, "pin-forgot").trigger("click");
    const text = byId(screen, "pin-forgotten").text();
    for (const part of ["Nobody can look up or reset your PIN", "AI chats", "lost for good"]) expect(text).toContain(part);
    await byId(screen, "pin-back").trigger("click");
    expect(byId(screen, "pin-key-1").exists()).toBe(true);

    await byId(screen, "pin-forgot").trigger("click");
    await byId(screen, "pin-erase").trigger("click");
    expect(h.platform.erased).toBe(0);
    await byId(screen, "pin-erase-yes").trigger("click");
    await flushPromises();
    expect(h.platform.erased).toBe(1);
  });

  it("says that the PIN is for a call that somebody has accepted before the app had started", async () => {
    await closed();
    h.platform.isWaited = true;
    let screen!: VueWrapper;
    await startLocked(async () => {
      screen = await show(LockScreen);
      await vi.waitFor(() => expect(screen.text()).toContain("Enter your PIN to answer the call"));
      const { enterPin } = await import("../../model/app-lock");
      await enterPin(MAIN_PIN);
    });
    await flushPromises();
    expect(screen.text()).not.toContain("answer the call"); // the next time it is a lock like any other
  });

  it("does not let somebody try for ever when the hardware does not answer, and erases nothing by itself", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await closed();
    const unlock = vi.spyOn(currentVault()!, "unlock").mockRejectedValue(new Error("KEYSTORE"));
    const screen = await show(LockScreen);
    for (let i = 0; i < 2; i++) {
      await tap(screen, MAIN_PIN);
      await vi.waitFor(() => expect(byId(screen, "pin-message").text()).toBe("The PIN could not be checked. Try again."));
    }
    await tap(screen, MAIN_PIN);
    await vi.waitFor(() => expect(byId(screen, "pin-forgotten").text()).toContain("Restart the device and try again"));
    expect(byId(screen, "pin-erase").exists()).toBe(true);
    expect([h.platform.erased, h.platform.tries]).toEqual([0, null]);

    unlock.mockRestore(); // it answers again
    await byId(screen, "pin-back").trigger("click");
    await tap(screen, MAIN_PIN);
    await vi.waitFor(() => expect(screen.emitted("opened")).toHaveLength(1));
  });

  it("says when the hardware key is gone, for example on another phone, and how to get back in", async () => {
    await closed();
    vi.spyOn(currentVault()!, "unlock").mockResolvedValue({ ok: false, reason: "device-key-lost" });
    const screen = await show(LockScreen);
    await tap(screen, MAIN_PIN);
    await vi.waitFor(() => expect(byId(screen, "pin-forgotten").exists()).toBe(true));
    const text = byId(screen, "pin-forgotten").text();
    for (const part of ["came from another phone", "private key or your 12 words", "do not erase anything"]) {
      expect(text).toContain(part);
    }
    expect(h.platform.erased).toBe(0);
  });

  it("does not call it a wrong PIN when the data is damaged", async () => {
    await closed();
    localStorage.setItem("forta-chat:vault", "{}");
    const screen = await show(LockScreen);
    await byId(screen, "pin-field").setValue(MAIN_PIN);
    await screen.find("form").trigger("submit");
    await vi.waitFor(() => expect(byId(screen, "pin-forgotten").text()).toContain("damaged"));
  });
});

describe("the lock over a running app", () => {
  beforeEach(async () => {
    closePage();
    await startLocked(async () => {
      const { enterPin } = await import("../../model/app-lock");
      await enterPin(MAIN_PIN);
    });
  });

  it("goes up and comes down", async () => {
    const layer = await show(AppLockLayer);
    expect(byId(layer, "lock-screen").exists()).toBe(false);
    lockNow();
    await flushPromises();
    expect([byId(layer, "lock-screen").exists(), isHidden()]).toEqual([true, true]);
    await tap(layer, MAIN_PIN);
    await vi.waitFor(() => expect(byId(layer, "lock-screen").exists()).toBe(false));
    expect(isHidden()).toBe(false);
  });

  it("the Back button leaves the app instead of reaching what is behind", async () => {
    await show(AppLockLayer);
    expect(h.back.priority).toBeGreaterThan(100); // before viewers and players
    expect(h.back.handler()).toBe(false);
    lockNow();
    expect(h.back.handler()).toBe(true);
    await vi.waitFor(() => expect(h.minimized).toHaveBeenCalledOnce());
    expect(isAppLocked()).toBe(true);
    h.call.isInCall = true; // in front of the lock: Back is for the call
    expect(h.back.handler()).toBe(false);
  });

  it("offers the way back to a call that was made small", async () => {
    const layer = await show(AppLockLayer);
    Object.assign(h.call, { isInCall: true, minimized: true });
    lockNow();
    await flushPromises();
    await layer.find("button").trigger("click");
    expect(h.call.minimized).toBe(false);
    expect(isAppLocked()).toBe(true);
  });

  it("goes also when the app was killed right after the last account had signed out", async () => {
    for (const { address } of currentVault()!.accounts()) currentVault()!.removeAccount(address);
    h.auth.sessions = [];
    await show(AppLockLayer);
    await vi.waitFor(() => expect(isVaultOn()).toBe(false));
  });

  it("goes for good when the last account signs out", async () => {
    await show(AppLockLayer);
    currentVault()!.removeAccount(ANNA.address);
    h.auth.sessions = [];
    await flushPromises();
    expect(isVaultOn()).toBe(true); // the vault still has the second one
    for (const { address } of currentVault()!.accounts()) currentVault()!.removeAccount(address);
    h.auth.sessions = [1];
    await flushPromises();
    h.auth.sessions = [];
    await vi.waitFor(() => expect(isVaultOn()).toBe(false));
  });
});
