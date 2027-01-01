// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutoLockHost } from "../auto-lock";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  call: { hasLiveCall: false },
  host: null as unknown as AutoLockHost,
  theme: null as unknown as { isDarkMode: boolean },
  auth: { activeAddress: null as string | null, syncSessionsFromStorage: vi.fn() },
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
    }),
  };
});
vi.mock("@/entities/call", () => ({ useCallStore: () => h.call }));
vi.mock("@/entities/theme", () => ({ useThemeStore: () => h.theme }));
vi.mock("../auto-lock", () => ({
  startAutoLock: (host: AutoLockHost) => {
    h.host = host;
    return () => undefined;
  },
}));

import { nextTick, reactive } from "vue";
import { isAppLocked } from "@/shared/lib/app-lock";
import { currentVault } from "@/shared/lib/vault";
import type { Vault } from "@/shared/lib/vault/vault";
import { LOCK_SIGNAL_KEY, enterPin, lockNow } from "../app-lock";
import { startLockWatch } from "../lock-watch";
import { testAccount } from "@/shared/lib/vault/__tests__/test-storage";
import { ANNA, MAIN_PIN, WORK, opened, seedWithPin, stubReload } from "@/test-utils/locked-app";

let stop: () => void;
let reload: ReturnType<typeof stubReload>;
/** What the browser sends to the other tabs after `change`. */
async function inOtherTab(change: (vault: Vault) => Promise<unknown>): Promise<void> {
  const other = await opened(MAIN_PIN);
  await other.flush();
  const before = { ...localStorage };
  await change(other);
  await other.flush();
  for (const key of new Set([...Object.keys(before), ...Object.keys(localStorage)])) {
    if (before[key] !== localStorage.getItem(key)) tell(key);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
const tell = (key: string): void => {
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
};
const press = (key: string, target: EventTarget = document.body): boolean => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  let arrived = false;
  const listener = (): void => { arrived = true; };
  window.addEventListener("keydown", listener);
  target.dispatchEvent(event);
  window.removeEventListener("keydown", listener);
  return arrived;
};

beforeEach(async () => {
  h.auth.activeAddress = (await seedWithPin()).active();
  h.auth.syncSessionsFromStorage.mockClear();
  h.platform.reset();
  h.call.hasLiveCall = false;
  h.theme = reactive({ isDarkMode: false });
  document.body.innerHTML = "<input id=chat><div data-lock-layer><input id=pin></div>";
  reload = stubReload();
  stop = startLockWatch();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
});

describe("other tabs of the browser", () => {
  it("lock together", () => {
    tell(LOCK_SIGNAL_KEY);
    expect(isAppLocked()).toBe(true);
  });

  it("see tokens and drafts the others have written, without starting anew", async () => {
    await inOtherTab(async (other) => other.set(ANNA.address, "bastyon-chat:draft:!a:s", "written over there"));
    expect(currentVault()!.get(ANNA.address, "bastyon-chat:draft:!a:s")).toBe("written over there");
    expect(reload).not.toHaveBeenCalled();
  });

  it("list an account that another one has added, and go on with the one on their screen", async () => {
    const NEW = testAccount(3);
    await inOtherTab(async (other) => {
      other.addAccount(NEW.address, NEW.privateKey, 9);
      other.setActive(WORK.address);
    });
    const vault = currentVault()!;
    expect(vault.accounts().map((a) => a.privateKey)).toEqual([ANNA.privateKey, WORK.privateKey, NEW.privateKey]);
    expect(vault.active()).toBe(ANNA.address);
    expect(h.auth.syncSessionsFromStorage).toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("start anew when the account on their screen was signed out over there, not with another one", async () => {
    await inOtherTab(async (other) => other.removeAccount(WORK.address));
    expect(currentVault()!.accounts().map((a) => a.address)).toEqual([ANNA.address]);
    expect(reload).not.toHaveBeenCalled();
    const NEW = testAccount(3);
    await inOtherTab(async (other) => {
      other.addAccount(NEW.address, NEW.privateKey, 9);
      other.removeAccount(ANNA.address);
    });
    expect(reload).toHaveBeenCalled();
  });

  it("start anew when the PIN was changed or removed, not when only something was saved", async () => {
    await inOtherTab(async (other) => other.set(null, "lock-settings", "{}"));
    expect(reload).not.toHaveBeenCalled();
    await inOtherTab((other) => other.changePin(MAIN_PIN, "602214"));
    expect(reload).toHaveBeenCalledOnce();
    localStorage.removeItem("forta-chat:vault");
    tell("forta-chat:vault");
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
  });
});

describe("the keyboard", () => {
  it("reaches the lock screen and nothing behind it", () => {
    const [chat, pin] = [document.getElementById("chat")!, document.getElementById("pin")!];
    expect([press("a", chat), press("Escape")]).toEqual([true, true]);
    lockNow();
    expect([press("a", chat), press("1", chat), press("Escape"), press("k")]).toEqual([false, false, false, false]);
    // Digits typed with nothing in focus are for the number pad.
    expect([press("1"), press("Backspace"), press("Tab"), press("x", pin)]).toEqual([true, true, true, true]);
  });
});

describe("a computer nobody touches", () => {
  it("does not count as left during a call or while something plays", async () => {
    expect(h.host.isBusy()).toBe(false);
    h.call.hasLiveCall = true;
    expect(h.host.isBusy()).toBe(true);
    h.call.hasLiveCall = false;
    document.body.innerHTML = "<video></video>";
    Object.defineProperty(document.querySelector("video")!, "paused", { value: false });
    expect(h.host.isBusy()).toBe(true);
  });
});

it("the native cover follows the colours of the page", async () => {
  h.platform.states = [];
  h.theme.isDarkMode = true;
  await nextTick();
  expect(h.platform.states).toHaveLength(1);
});

it("stops with everything visible", async () => {
  lockNow();
  stop();
  expect(isAppLocked()).toBe(false);
  tell(LOCK_SIGNAL_KEY);
  expect(isAppLocked()).toBe(false);
  expect((await enterPin(MAIN_PIN)).kind).toBe("opened");
});
