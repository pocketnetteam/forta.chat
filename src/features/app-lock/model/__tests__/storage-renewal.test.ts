// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({ platform: null as unknown as TestPlatform, renew: vi.fn<() => Promise<boolean>>() }));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});

import type { LockPlatform } from "@/shared/lib/app-lock/lock-platform";
import type { TestJournal } from "@/shared/lib/vault/__tests__/test-storage";
import { vaultDisk } from "@/shared/lib/vault";
import { renewStorage } from "../storage-renewal";
import { seedAccounts, seedWithPin } from "@/test-utils/locked-app";

const FIVE_MINUTES = 5 * 60_000;
const snapshot = () => (vaultDisk as unknown as { journal: TestJournal }).journal.content?.snapshot;
const locale = () => snapshot()?.get("forta-chat:locale");
const leave = (hidden = true): void => {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(async () => {
  await seedWithPin();
  localStorage.setItem("forta-chat:locale", "ru");
  h.renew.mockReset().mockResolvedValue(true);
  h.platform.reset();
  (h.platform as LockPlatform).renewStorage = h.renew;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  localStorage.removeItem("forta-chat:vault-renewal");
  leave(); // nothing to do any more: the timer goes
  leave(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("new files for localStorage", () => {
  it("are asked for once everything else in it has been written down", async () => {
    h.renew.mockImplementation(async () => {
      expect(locale()).toBe("ru");
      return true;
    });
    await renewStorage();
    expect(h.renew).toHaveBeenCalledOnce();
    expect(JSON.stringify([...snapshot()!])).not.toMatch(/vault|sessions/);
  });

  it("the copy follows what changes: every few minutes, and when the app is left", async () => {
    await renewStorage();
    localStorage.setItem("forta-chat:locale", "en");
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(locale()).toBe("en");
    localStorage.setItem("forta-chat:locale", "de");
    leave();
    await vi.waitFor(() => expect(locale()).toBe("de"));
  });

  it("are no matter where there is nothing plain in the old ones, no PIN, or no way to replace them", async () => {
    localStorage.setItem("forta-chat:vault-renewal", "done:1");
    await renewStorage();
    seedAccounts();
    await renewStorage();
    await seedWithPin();
    delete (h.platform as LockPlatform).renewStorage;
    await renewStorage();
    expect([h.renew.mock.calls.length, vi.getTimerCount(), snapshot()]).toEqual([0, 0, null]);
  });

  it("the copying ends when Android does not want them any more, or the PIN is turned off", async () => {
    h.renew.mockResolvedValue(false);
    await renewStorage();
    expect(vi.getTimerCount()).toBe(0);
    h.renew.mockResolvedValue(true);
    await renewStorage();
    expect(vi.getTimerCount()).toBe(1);
    localStorage.removeItem("forta-chat:vault-renewal");
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("are asked for again after a failure, and not before the copy is there", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const save = vi.spyOn(vaultDisk, "saveSnapshot").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    await renewStorage();
    expect(h.renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect([save.mock.calls.length, h.renew.mock.calls.length]).toEqual([2, 1]);
  });
});
