// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock("@/shared/lib/notifications/web-notifier", () => ({ closeNotifications: h.close }));

import { resetVaultDisk } from "@/shared/lib/vault/__tests__/test-storage";
import { vaultDisk } from "@/shared/lib/vault";
import { PinAttempts } from "../attempts";
import { lockPlatform } from "../lock-platform";
import type { LockedNotifications } from "../lock-settings";

describe("the lock in a browser and on a desktop", () => {
  it("takes the notifications away that say more than those behind the lock may", async () => {
    const tell = async (locked: boolean, notifications: LockedNotifications): Promise<number> => {
      h.close.mockClear();
      await lockPlatform.setState({ pin: true, locked, notifications });
      return h.close.mock.calls.length;
    };
    expect([await tell(true, "hidden"), await tell(true, "none"), await tell(true, "full")]).toEqual([1, 1, 0]);
    expect(await tell(false, "hidden")).toBe(0);
  });
});

describe("the count of wrong PINs in a browser", () => {
  const attempts = new PinAttempts(lockPlatform.attempts);
  const wrong = async (times: number): Promise<void> => {
    for (let i = 0; i < times; i++) await attempts.begin();
  };

  beforeEach(async () => {
    localStorage.clear();
    resetVaultDisk();
    await vaultDisk.create(new Map([["forta-chat:vault", "{}"]]), Date.now());
  });
  afterEach(() => vi.restoreAllMocks());

  it("is not taken back by killing it before localStorage is on the disk", async () => {
    const before = Object.entries({ ...localStorage });
    await wrong(5);
    localStorage.clear();
    for (const [key, value] of before) localStorage.setItem(key, value);
    expect(await attempts.wait()).toBe(0);
    await vaultDisk.recover(); // the next start
    expect(await attempts.wait()).toBeGreaterThan(29_000);
  });

  it("is written on top of the newest vault, should a full disk have kept an old one in the journal", async () => {
    const journal = resetVaultDisk();
    await vaultDisk.create(new Map([["forta-chat:vault", "old"]]), Date.now());
    const old = journal.content;
    await vaultDisk.commit(new Map([["forta-chat:vault", "new"]]));
    journal.content = old;
    await wrong(1);
    await vaultDisk.recover();
    expect(localStorage.getItem("forta-chat:vault")).toBe("new");
  });

  it("goes on in memory when the disk is full: the right PIN still has to open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const commit = vi.spyOn(vaultDisk, "commit").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
    await wrong(5);
    expect(await attempts.wait()).toBeGreaterThan(29_000);
    await lockPlatform.attempts.write(null);
    await (await attempts.begin()).passed();
    expect(await attempts.wait()).toBe(0);

    commit.mockRestore();
    await wrong(1);
    expect(JSON.parse(localStorage.getItem("forta-chat:vault-tries")!)).toMatchObject({ fails: 1 });
  });
});
