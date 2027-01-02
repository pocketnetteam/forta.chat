// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ElectronAPI } from "@/shared/types/electron";

const h = vi.hoisted(() => ({ api: {} as Partial<ElectronAPI>, close: vi.fn() }));
vi.mock("@/shared/lib/platform", async (original) => ({
  ...(await original<typeof import("@/shared/lib/platform")>()),
  isElectron: true,
  getElectronAPI: () => h.api,
}));
vi.mock("@/shared/lib/notifications/web-notifier", () => ({ closeNotifications: h.close }));

import { lockPlatform } from "../lock-platform";

beforeEach(() => { h.api = {}; });

describe("the lock in the desktop app", () => {
  it("tells the main process whether there is a PIN and whether it was entered, and nothing else", async () => {
    const setLockState = vi.fn(async () => undefined);
    h.api = { setLockState };
    await lockPlatform.setState({ pin: true, locked: true, accounts: ["PAnna"], notifications: "none", color: "#fff" });
    expect(setLockState.mock.calls).toEqual([[{ pin: true, locked: true }]]);
    expect(h.close).toHaveBeenCalledOnce(); // like in a browser
  });

  it("leaves the files of the page and the opened keys to it", async () => {
    const tickets: string[] = [];
    h.api = {
      renewStorage: async () => true,
      eraseStorage: async () => true,
      putLockTicket: async (ticket) => tickets.push(ticket) > 0,
      takeLockTicket: async () => tickets.pop() ?? null,
    };
    expect([await lockPlatform.renewStorage!(), await lockPlatform.erase()]).toEqual([true, true]);
    expect([await lockPlatform.putTicket("keys"), await lockPlatform.takeTicket()]).toEqual([true, "keys"]);
  });

  it("does it like a browser where the main process cannot", async () => {
    await lockPlatform.setState({ pin: true, locked: false });
    expect([await lockPlatform.renewStorage!(), await lockPlatform.erase()]).toEqual([false, false]);
    expect([await lockPlatform.putTicket("keys"), await lockPlatform.takeTicket()]).toEqual([false, null]);
  });
});
