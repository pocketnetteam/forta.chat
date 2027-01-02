// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({ platform: null as unknown as TestPlatform }));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});

import { eraseDevice } from "../erase-device";
import { PAYMENT_DB_NAME, VAULT_DB_NAME } from "@/shared/config";
import { vaultDisk } from "@/shared/lib/vault";
import { ANNA, seedWithPin, stubReload } from "@/test-utils/locked-app";

const makeDatabase = (name: string): Promise<void> => new Promise((resolve) => {
  const request = indexedDB.open(name);
  request.onsuccess = () => {
    request.result.close();
    resolve();
  };
});

beforeEach(() => h.platform.reset());

describe("erasing this device", () => {
  it("leaves nothing of any account in a browser, and starts anew", async () => {
    const reload = stubReload();
    h.platform.erase = async () => false;
    await seedWithPin();
    sessionStorage.setItem("something", "1");
    const databases = [`bastyon-chat-${ANNA.address}`, "matrix-js-sdk:abc", PAYMENT_DB_NAME, VAULT_DB_NAME];
    await Promise.all(databases.map(makeDatabase));
    const order: Array<[string, number]> = [];
    const erase = vaultDisk.erase.bind(vaultDisk);
    vi.spyOn(vaultDisk, "erase").mockImplementation(async () => {
      order.push(["the journal", localStorage.length]);
      await erase();
    });
    const remove = indexedDB.deleteDatabase.bind(indexedDB);
    vi.spyOn(indexedDB, "deleteDatabase").mockImplementation((name) => {
      order.push([name, localStorage.length]);
      return remove(name);
    });
    await eraseDevice();
    // A start would bring the vault back from its journal: that goes before the copy in localStorage.
    expect(order[0]).toEqual(["the journal", expect.any(Number)]);
    expect(order.map(([, left]) => left > 0)).toEqual([true, false, false, false, false]);
    expect(await vaultDisk.recover()).toBe(false);
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    expect(await indexedDB.databases()).toEqual([]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("is left to the system on Android, which closes the app", async () => {
    const reload = stubReload();
    reload.mockClear();
    h.platform.erase = async () => {
      h.platform.erased++;
      return true;
    };
    await seedWithPin();
    await eraseDevice();
    expect([h.platform.erased, reload.mock.calls.length]).toEqual([1, 0]);
  });
});
