// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  auth: { activeAddress: null as string | null, resumeAfterUnlock: vi.fn(), forgetKeysWhileLocked: vi.fn() },
  call: { hasLiveCall: false },
  closeNotifications: vi.fn(),
}));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/call", () => ({ useCallStore: () => h.call }));
vi.mock("@/shared/lib/notifications/web-notifier", () => ({ closeNotifications: h.closeNotifications }));

import { isAppLocked } from "@/shared/lib/app-lock";
import { currentVault, isVaultOn, vaultDisk, vaultRevision } from "@/shared/lib/vault";
import { noDeviceKey } from "@/shared/lib/vault/device-key";
import { saveShareData } from "@/shared/lib/share-target";
import {
  LOCK_SIGNAL_KEY,
  dropVault,
  enterPin,
  isAskedAgain,
  lockNow,
  setRunning,
  startLocked,
} from "../app-lock";
import {
  ANNA,
  MAIN_PIN,
  SEPARATE_PIN,
  WORK,
  WRONG_PIN,
  closePage,
  isHidden,
  opened,
  seedWithPin,
  stubReload,
} from "@/test-utils/locked-app";

const addresses = () => currentVault()!.accounts().map((a) => a.address);
/** The next start of the page: `pin` is typed as soon as it is asked for. */
async function start(pin: string): Promise<{ asked: number }> {
  setRunning(false);
  closePage();
  let asked = 0;
  await startLocked(async () => {
    asked++;
    expect([isAppLocked(), isHidden(), currentVault()!.state]).toEqual([true, true, "locked"]);
    expect((await enterPin(pin)).kind).toBe("opened");
  });
  h.auth.activeAddress = currentVault()!.active();
  return { asked };
}
let reload: ReturnType<typeof stubReload>;

beforeEach(async () => {
  h.auth.activeAddress = (await seedWithPin({ separate: true })).active();
  h.platform.reset();
  h.call.hasLiveCall = false;
  vi.clearAllMocks();
  h.auth.forgetKeysWhileLocked.mockImplementation(() => currentVault()!.veil());
  reload = stubReload();
});
afterEach(() => {
  setRunning(false);
  vi.restoreAllMocks();
});

describe("a start with a PIN", () => {
  it("asks for it before anything is read, and opens what it opens", async () => {
    const revision = vaultRevision.value;
    expect(await start(MAIN_PIN)).toEqual({ asked: 1 });
    expect(addresses()).toEqual([ANNA.address, WORK.address]);
    expect([isAppLocked(), isHidden()]).toEqual([false, false]);
    expect(vaultRevision.value).toBeGreaterThan(revision);

    await start(SEPARATE_PIN);
    expect(addresses()).toEqual([WORK.address]);
  });

  it("tells native that it is locked, with settings only once they can be read, and shows the page to be covered no more", async () => {
    await start(MAIN_PIN);
    expect(h.platform.states).toEqual([
      { pin: true, locked: true },
      { pin: true, locked: false, autoLockMs: 60_000, notifications: "hidden", accounts: null },
    ]);
    expect(h.platform.uncovered).toBe(1);
  });

  it("names only the account of a separate PIN to native: for the others nothing may be announced", async () => {
    await start(SEPARATE_PIN);
    expect(h.platform.states.at(-1)).toMatchObject({ locked: false, accounts: [WORK.address] });
    setRunning(true);
    lockNow();
    expect(h.platform.states.at(-1)).toMatchObject({ locked: true, accounts: [WORK.address] });
  });

  it("takes in and removes plain copies that an interrupted change has left", async () => {
    localStorage.setItem("forta-chat:sessions", JSON.stringify([{ ...ANNA, addedAt: 1 }]));
    await start(MAIN_PIN);
    expect(localStorage.getItem("forta-chat:sessions")).toBeNull();
  });

  it("lets old hardware keys go, but never the one it was opened with", async () => {
    const keepOnly = vi.fn(async () => undefined);
    h.platform.deviceKeys = [{ ...noDeviceKey, keepOnly }];
    await start(SEPARATE_PIN);
    expect(keepOnly).toHaveBeenCalledExactlyOnceWith(currentVault()!.deviceKey);
  });

  it("leaves nothing hidden when the lock screen itself fails", async () => {
    closePage();
    await expect(startLocked(() => Promise.reject(new Error("no screen")))).rejects.toThrow("no screen");
    expect([isAppLocked(), isHidden()]).toEqual([false, false]);
    expect(currentVault()!.state).toBe("locked"); // and nothing opened
  });
});

describe("a PIN that was turned off a moment before the app was killed", () => {
  /** The database knows it, localStorage is as it was before. */
  async function turnOffAndKill(): Promise<void> {
    const before = Object.entries({ ...localStorage });
    await dropVault(currentVault()!);
    expect(localStorage.getItem("forta-chat:sessions")).toContain(ANNA.privateKey);
    localStorage.clear();
    for (const [key, value] of before) localStorage.setItem(key, value);
    await vaultDisk.recover(); // what the next start does first
  }

  it("is asked for once more, and says so; then it is off", async () => {
    await turnOffAndKill();
    closePage();
    let hint = false;
    await startLocked(async () => {
      hint = isAskedAgain.value;
      await enterPin(MAIN_PIN);
    });
    expect([hint, isVaultOn(), currentVault(), isAppLocked()]).toEqual([true, false, null, false]);
    expect(JSON.parse(localStorage.getItem("forta-chat:sessions")!)).toMatchObject([ANNA, WORK]);
    // Android hears first that the vault was opened: then it does not need the old files any more.
    expect(h.platform.states).toEqual([
      { pin: true, locked: true },
      { pin: true, locked: false },
      { pin: false, locked: false, accounts: null },
    ]);
  });

  it("stays for whoever has only the separate PIN", async () => {
    await turnOffAndKill();
    await start(SEPARATE_PIN);
    expect([isVaultOn(), addresses()]).toEqual([true, [WORK.address]]);
    expect(localStorage.getItem("forta-chat:sessions")).toBeNull();
  });

  it("stays, with every key in the vault, when it cannot be turned off now", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await turnOffAndKill();
    vi.spyOn(vaultDisk, "retire").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    await start(MAIN_PIN);
    expect([isVaultOn(), addresses()]).toEqual([true, [ANNA.address, WORK.address]]);
    expect(warn).toHaveBeenCalled();
  });
});

describe("the lock over a running app", () => {
  beforeEach(async () => {
    await start(MAIN_PIN);
    setRunning(true);
    h.platform.states = [];
  });

  it("hides everything, takes the keys away and tells the other tabs", async () => {
    lockNow();
    expect([isAppLocked(), isHidden()]).toEqual([true, true]);
    expect(h.auth.forgetKeysWhileLocked).toHaveBeenCalledOnce();
    expect(localStorage.getItem(LOCK_SIGNAL_KEY)).not.toBeNull();
    expect(h.platform.states).toMatchObject([{ pin: true, locked: true, autoLockMs: 60_000 }]);

    lockNow(); // already locked
    expect(h.auth.forgetKeysWhileLocked).toHaveBeenCalledOnce();
    expect(await enterPin(MAIN_PIN)).toEqual({ kind: "opened" });
    expect(h.auth.resumeAfterUnlock).toHaveBeenCalledOnce();
    expect([isAppLocked(), isHidden()]).toEqual([false, false]);
    expect(h.platform.states.at(-1)).toMatchObject({ locked: false });
    expect(reload).not.toHaveBeenCalled();
  });

  it("ends a film in full screen and silences it, but not a call", () => {
    document.body.innerHTML = "<video id=film></video><video id=loop muted></video><div data-lock-layer><video id=call></video></div>";
    const [film, loop, call] = [...document.querySelectorAll("video")];
    loop.muted = true;
    const paused = [film, loop, call].map((video) => vi.spyOn(video, "pause").mockImplementation(() => undefined));
    const exit = vi.fn(async () => undefined);
    Object.assign(document, { exitFullscreen: exit });
    Object.defineProperty(document, "fullscreenElement", { value: film, configurable: true });
    lockNow();
    Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
    expect(exit).toHaveBeenCalledOnce();
    expect(paused.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0]);
  });

  it("does not send the signal of another tab back to it", () => {
    lockNow({ tellOthers: false });
    expect(isAppLocked()).toBe(true);
    expect(localStorage.getItem(LOCK_SIGNAL_KEY)).toBeNull();
  });

  it("opens again when the PIN is turned off under it: nobody could open it any more", () => {
    lockNow();
    setRunning(false);
    expect([isAppLocked(), isHidden()]).toEqual([false, false]);
    lockNow();
    expect(isAppLocked()).toBe(false);
  });

  it("the other PIN starts the page anew, with only its own account afterwards", async () => {
    lockNow();
    expect(await enterPin(SEPARATE_PIN)).toEqual({ kind: "restarting", again: false });
    expect(h.closeNotifications).toHaveBeenCalledExactlyOnceWith(); // those of the other accounts
    expect(reload).toHaveBeenCalledOnce();
    // Until the page is gone nothing of it opens.
    expect([isAppLocked(), addresses()]).toEqual([true, [ANNA.address, WORK.address]]);

    closePage();
    const askPin = vi.fn();
    await startLocked(askPin);
    expect(askPin).not.toHaveBeenCalled();
    expect(addresses()).toEqual([WORK.address]);
  });

  it("asks once more where the opened keys have no safe place, and says so", async () => {
    h.platform.hasTicketPlace = false;
    lockNow();
    expect(await enterPin(SEPARATE_PIN)).toEqual({ kind: "restarting", again: true });
    expect(await start(SEPARATE_PIN)).toEqual({ asked: 1 });
    expect(isAskedAgain.value).toBe(true);
    await start(SEPARATE_PIN);
    expect(isAskedAgain.value).toBe(false);
  });

  it("starts anew when its account was signed out in another tab: it has nothing to go on with", async () => {
    lockNow();
    const other = await opened(MAIN_PIN);
    other.setActive(WORK.address);
    await other.flush();
    expect((await enterPin(MAIN_PIN)).kind).toBe("opened"); // only shown there: no matter here
    expect(currentVault()!.active()).toBe(ANNA.address);

    lockNow();
    other.removeAccount(ANNA.address);
    await other.flush();
    h.auth.resumeAfterUnlock.mockClear();
    expect(await enterPin(MAIN_PIN)).toEqual({ kind: "restarting", again: true });
    expect([reload.mock.calls.length, h.auth.resumeAfterUnlock.mock.calls.length, isAppLocked()]).toEqual([1, 0, true]);
    await start(MAIN_PIN);
    expect([isAskedAgain.value, addresses()]).toEqual([true, [WORK.address]]);
  });

  it("takes along what is being shared into Forta, into the account that is opened", async () => {
    lockNow();
    saveShareData({ text: "from another app" } as never);
    await enterPin(SEPARATE_PIN);
    closePage();
    await startLocked(() => Promise.reject(new Error("asked")));
    expect(currentVault()!.get(null, "bastyon-chat-share-data")).toContain("from another app");
  });

  it("does not cut off a call: the other PIN has to wait for its end", async () => {
    lockNow();
    h.call.hasLiveCall = true;
    expect(await enterPin(SEPARATE_PIN)).toEqual({ kind: "in-call" });
    expect([reload.mock.calls.length, h.platform.ticket, isAppLocked()]).toEqual([0, null, true]);
    expect(await enterPin(MAIN_PIN)).toEqual({ kind: "opened" });
  });

  it("a ticket nobody can use leads to the PIN, not past it", async () => {
    for (const ticket of ["nonsense", JSON.stringify({ ticket: "[null,\"AAAA\"]", share: null })]) {
      closePage();
      h.platform.ticket = ticket;
      const askPin = vi.fn(async () => undefined);
      await startLocked(askPin).catch(() => undefined);
      expect(askPin).toHaveBeenCalledOnce();
      expect(currentVault()!.state).toBe("locked");
    }
  });
});

describe("wrong PINs", () => {
  it("cost time from the fifth on, and killing the page does not give the tries back", async () => {
    closePage();
    await startLocked(async () => {
      const waits = [];
      for (let i = 0; i < 5; i++) {
        const result = await enterPin(WRONG_PIN);
        waits.push(result.kind === "wrong" && result.waitMs);
      }
      expect(waits).toEqual([0, 0, 0, 0, 30_000]);
      // Not even the right one is looked at now.
      expect(await enterPin(MAIN_PIN)).toEqual({ kind: "wait", waitMs: 30_000 });
    });
    closePage();
    await startLocked(async () => {
      expect((await enterPin(MAIN_PIN)).kind).toBe("wait");
      h.platform.now += 30_000;
      expect((await enterPin(MAIN_PIN)).kind).toBe("opened");
    });
  });

  it("a right one is no way to clear the count", async () => {
    await start(MAIN_PIN);
    setRunning(true);
    for (let i = 0; i < 4; i++) {
      lockNow();
      await enterPin(WRONG_PIN);
      await enterPin(MAIN_PIN);
    }
    lockNow();
    expect(await enterPin(WRONG_PIN)).toEqual({ kind: "wrong", waitMs: 30_000 });
  });

  it("a check that comes to no answer costs no try: nobody knows whether the PIN was right", async () => {
    closePage();
    await startLocked(async () => {
      vi.spyOn(currentVault()!, "unlock").mockRejectedValueOnce(new Error("the hardware does not answer"));
      await expect(enterPin(MAIN_PIN)).rejects.toThrow("does not answer");
      expect(h.platform.tries).toBeNull();
      expect((await enterPin(MAIN_PIN)).kind).toBe("opened");
    });
  });

  it("a vault that no PIN can open is told apart from a wrong PIN and costs no try", async () => {
    closePage();
    localStorage.setItem("forta-chat:vault", "{}");
    await startLocked(async () => {
      expect(await enterPin(MAIN_PIN)).toEqual({ kind: "broken", reason: "damaged" });
      localStorage.removeItem("forta-chat:vault");
      expect(await enterPin(MAIN_PIN)).toEqual({ kind: "broken", reason: "gone" });
    });
    expect(h.platform.tries).toBeNull();
    expect(isVaultOn()).toBe(true); // what this page thinks; it starts anew
  });
});
