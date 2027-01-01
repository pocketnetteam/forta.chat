// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  auth: null as unknown as { sessions: Array<{ address: string; privateKey: string }>; registrationPending: boolean },
  toast: vi.fn(),
  hasCrypto: true,
  system: "browser" as "browser" | "desktop" | "phone",
}));
vi.mock("@/shared/lib/platform", async (original) => ({
  ...(await original<typeof import("@/shared/lib/platform")>()),
  get isNative() { return h.system === "phone"; },
  get isWeb() { return h.system === "browser"; },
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
      syncSessionsFromStorage: () => undefined,
    }),
  };
});
vi.mock("@/entities/call", () => ({ useCallStore: () => ({ hasLiveCall: false }) }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ rooms: [] }) }));
vi.mock("@/entities/user/model", () => ({
  useUserStore: () => ({ getUser: (address: string) => ({ name: address === "PTestAddress1xxxxxxxxxxxxxxxxxxxx" ? "Anna" : "Work" }) }),
}));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("../../lib/key-check", () => ({
  provesSavedKey: (typed: string, account: { privateKey: string }) => typed === account.privateKey.slice(-6),
}));
vi.mock("@/shared/lib/vault/crypto", async (original) => ({
  ...(await original<typeof import("@/shared/lib/vault/crypto")>()),
  calibrateIterations: async () => 10,
  isCryptoAvailable: () => h.hasCrypto,
}));

import { currentVault, isVaultOn, setCurrentVault } from "@/shared/lib/vault";
import { readLockSettings } from "@/shared/lib/app-lock/lock-settings";
import { newVault, lockNow, setRunning } from "../../model/app-lock";
import PinSettings from "../PinSettings.vue";
import {
  ANNA,
  MAIN_PIN,
  SEPARATE_PIN,
  WORK,
  WRONG_PIN,
  seedAccounts,
  seedWithPin,
} from "@/test-utils/locked-app";

enableAutoUnmount(afterEach);
const byId = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);
const has = (wrapper: VueWrapper, ...ids: string[]): boolean[] => ids.map((id) => byId(wrapper, id).exists());
const show = async (): Promise<VueWrapper> => {
  const wrapper = mount(PinSettings, { attachTo: document.body, global: { stubs: { teleport: true, transition: false } } });
  await flushPromises();
  return wrapper;
};
async function tap(wrapper: VueWrapper, pin: string): Promise<void> {
  for (const digit of pin) await byId(wrapper, `pin-key-${digit}`).trigger("click");
  await flushPromises();
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000 });
const title = (wrapper: VueWrapper): string => wrapper.find(".pin-entry h2").text();

beforeEach(() => {
  setActivePinia(createPinia());
  h.auth = reactive({ sessions: [ANNA, WORK], registrationPending: false });
  Object.assign(h, { hasCrypto: true, system: "browser" });
  h.platform.reset();
  h.toast.mockClear();
});
afterEach(() => setRunning(false));

describe("without a PIN", () => {
  beforeEach(() => {
    seedAccounts();
    localStorage.setItem("forta-chat:locale", JSON.stringify("en"));
  });

  it("explains it first, and says what stays readable", async () => {
    const page = await show();
    for (const part of ["A forgotten PIN cannot be recovered", "Not encrypted: messages, photos and files"]) {
      expect(page.text()).toContain(part);
    }
    expect(has(page, "pin-set", "pin-lock-now", "pin-off", "pin-separate")).toEqual([true, false, false, false]);
  });

  it("asks for the end of every key, then twice for the PIN, and only then encrypts", async () => {
    const page = await show();
    await byId(page, "pin-set").trigger("click");
    for (const [name, account] of [["Anna", ANNA], ["Work", WORK]] as const) {
      expect(byId(page, "pin-key-check").text()).toContain(name);
      await byId(page, "pin-key-field").setValue("ffffff");
      await byId(page, "pin-key-check").trigger("submit");
      expect(page.find('[role="alert"]').text()).toBe("This does not match the key of this account.");
      await byId(page, "pin-key-field").setValue(account.privateKey.slice(-6));
      await byId(page, "pin-key-check").trigger("submit");
    }
    expect(title(page)).toBe("Choose a PIN");
    await tap(page, "111111");
    expect(byId(page, "pin-message").text()).toBe("Too easy to guess. Choose another one.");
    await tap(page, MAIN_PIN);
    expect([title(page), isVaultOn()]).toEqual(["Enter it once more", false]);
    await tap(page, MAIN_PIN);
    await until(() => expect(isVaultOn()).toBe(true));
    await until(() => expect(h.toast).toHaveBeenCalledWith("The PIN is set", "success"));
    expect(has(page, "pin-key-check", "pin-lock-now", "pin-separate", "pin-off")).toEqual([false, true, true, true]);
    expect(page.html()).not.toContain(ANNA.privateKey);
  });

  it("says where a copy of the data can be guessed or still shows old keys", async () => {
    const weakness = async (system: typeof h.system): Promise<string[]> => {
      h.system = system;
      const page = await show();
      const texts = page.findAll("li").slice(2).map((item) => item.text().slice(0, 10));
      page.unmount();
      return texts;
    };
    expect(await weakness("browser")).toEqual(["On a compu", "In a brows"]);
    expect(await weakness("desktop")).toEqual(["On a compu"]);
    expect(await weakness("phone")).toEqual([]); // not known before there is a PIN
    const vault = await seedWithPin(); // no hardware key in it
    expect(await weakness("phone")).toEqual(["The secure"]);
    vi.spyOn(vault, "deviceKey", "get").mockReturnValue("k1");
    expect(await weakness("phone")).toEqual([]);
  });

  it("shows a key only when asked to", async () => {
    const page = await show();
    await byId(page, "pin-set").trigger("click");
    expect(page.html()).not.toContain(ANNA.privateKey);
    await byId(page, "pin-key-show").trigger("click");
    expect(byId(page, "pin-key").text()).toBe(ANNA.privateKey);
  });

  it("offers none during a registration or without the means to encrypt", async () => {
    h.auth.registrationPending = true;
    let page = await show();
    expect([...has(page, "pin-set"), byId(page, "pin-obstacle").text()]).toEqual([
      false, "You can set a PIN when your registration is finished.",
    ]);
    h.auth.registrationPending = false;
    h.hasCrypto = false;
    page = await show();
    expect(byId(page, "pin-obstacle").text()).toContain("https");
  });
});

describe("with the main PIN", () => {
  beforeEach(async () => {
    await seedWithPin();
    localStorage.setItem("forta-chat:locale", JSON.stringify("en"));
  });

  it("keeps the choices and tells native", async () => {
    const page = await show();
    await byId(page, "pin-auto-lock-0").setValue(true);
    await byId(page, "pin-notifications-none").setValue(true);
    expect(readLockSettings()).toEqual({ autoLockMinutes: 0, lockedNotifications: "none" });
    expect(h.platform.states.at(-1)).toMatchObject({ pin: true, locked: false, autoLockMs: 0, notifications: "none" });
  });

  it("gives an account a PIN of its own, shows which, and takes it away again", async () => {
    const page = await show();
    await byId(page, "pin-account-set").trigger("click");
    await byId(page, `pin-account-${WORK.address}`).trigger("click");
    expect(title(page)).toBe("Enter your main PIN");
    await tap(page, WRONG_PIN);
    await until(() => expect(byId(page, "pin-message").text()).toBe("Wrong PIN"));
    await tap(page, MAIN_PIN);
    await until(() => expect(title(page)).toBe("Choose a PIN for this account"));
    await tap(page, MAIN_PIN);
    expect(byId(page, "pin-message").text()).toBe("The two PINs must be different.");
    await tap(page, SEPARATE_PIN);
    await tap(page, SEPARATE_PIN);
    await until(() => expect(byId(page, "pin-account-off").exists()).toBe(true));
    expect(byId(page, "pin-separate").text()).toContain("Opens: Work");

    await byId(page, "pin-account-off").trigger("click");
    await tap(page, MAIN_PIN);
    await until(() => expect(byId(page, "pin-account-set").exists()).toBe(true));
    expect(currentVault()!.hasSeparatePin).toBe(false);
  });

  it("needs two accounts for that", async () => {
    h.auth.sessions = [ANNA];
    const page = await show();
    expect(has(page, "pin-account-set")).toEqual([false]);
    expect(byId(page, "pin-separate").text()).toContain("at least two accounts");
  });

  it("turns the PIN off after saying what that means", async () => {
    const page = await show();
    await byId(page, "pin-off").trigger("click");
    expect(page.text()).toContain("your keys are stored without encryption again");
    await tap(page, MAIN_PIN);
    await until(() => expect(isVaultOn()).toBe(false));
    await until(() => expect(has(page, "pin-set", "pin-off")).toEqual([true, false]));
  });

  it("closes a dialog when the app locks: two number pads would both take the keys", async () => {
    setRunning(true);
    const page = await show();
    await byId(page, "pin-change").trigger("click");
    expect(byId(page, "pin-key-1").exists()).toBe(true);
    lockNow();
    await flushPromises();
    expect(byId(page, "pin-key-1").exists()).toBe(false);
  });
});

describe("with the separate PIN", () => {
  beforeEach(async () => {
    await (await seedWithPin({ separate: true })).flush();
    localStorage.setItem("forta-chat:locale", JSON.stringify("en"));
    const vault = newVault();
    await vault.unlock(SEPARATE_PIN);
    setCurrentVault(vault);
    h.auth.sessions = [WORK];
  });

  it("shows a PIN and what belongs to it, and no sign that there is another", async () => {
    const page = await show();
    expect(has(page, "pin-lock-now", "pin-change", "pin-auto-lock-1", "pin-separate", "pin-account-set", "pin-off")).toEqual(
      [true, true, true, false, false, false],
    );
    expect(page.text()).not.toMatch(/main PIN|separate|other accounts/i);
    await byId(page, "pin-change").trigger("click");
    expect(title(page)).toBe("Enter your current PIN");
  });

  it("the main PIN is just another wrong one there, and says so in the same words", async () => {
    const page = await show();
    await byId(page, "pin-change").trigger("click");
    await tap(page, MAIN_PIN);
    await until(() => expect(byId(page, "pin-message").text()).toBe("Wrong PIN"));
    await tap(page, SEPARATE_PIN);
    await until(() => expect(title(page)).toBe("Choose a PIN"));
    await tap(page, MAIN_PIN);
    await tap(page, MAIN_PIN);
    await until(() => expect(byId(page, "pin-message").text()).toBe("Choose another PIN"));
  });
});
