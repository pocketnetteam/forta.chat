// @vitest-environment happy-dom
/** With the real storage under it: localStorage and the database of the vault. */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  loaded: [] as string[],
  startLocked: vi.fn(async (askPin: () => Promise<void>) => askPin()),
  askPin: vi.fn(async () => undefined),
  isAndroid: true,
  setState: vi.fn(async () => undefined),
}));
vi.mock("@/features/app-lock", () => {
  h.loaded.push("app-lock");
  return { startLocked: h.startLocked };
});
vi.mock("@/app/ui/locked-start", () => {
  h.loaded.push("locked-start");
  return { askPinAtStart: h.askPin };
});
vi.mock("@/shared/lib/app-lock/lock-plugin", () => ({
  AppLock: { setState: h.setState },
}));
vi.mock("@/shared/lib/platform", async (original) => ({
  ...(await original<typeof import("@/shared/lib/platform")>()),
  get isAndroid() { return h.isAndroid; },
}));

import { VAULT_DB_NAME } from "@/shared/config";
import { __resetBootSignalsForTests, signalChatsInteractive } from "@/shared/lib/boot-signals";
import { createElectronApiMock } from "@/shared/lib/platform/create-electron-api-mock";
import { resetCurrentVaultForTests, setCurrentVault } from "@/shared/lib/vault/current-vault";
import type { Vault } from "@/shared/lib/vault/vault";
import { VaultDisk, vaultDisk } from "@/shared/lib/vault/vault-disk";
import { DbJournal } from "@/shared/lib/vault/db-journal";
import type { Journal } from "@/shared/lib/vault/vault-journal";
import { TestJournal, resetVaultDisk } from "@/shared/lib/vault/__tests__/test-storage";
import { noPinWasLost, passLock } from "../lock-gate";

const VAULT = new Map([["forta-chat:vault", "{}"], ["forta-chat:vault-data:abc", "sealed"]]);
const SESSIONS = JSON.stringify([{ address: "PA", privateKey: "11", addedAt: 1 }]);
const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
const warmUp = vi.fn();

const pinSetInOtherTab = (): void => {
  localStorage.setItem("forta-chat:vault", "{}");
  window.dispatchEvent(new StorageEvent("storage", { key: "forta-chat:vault", newValue: "{}", storageArea: localStorage }));
};
/** The page before this one: with a PIN that has just been confirmed. */
async function lastPage(run: (disk: VaultDisk) => Promise<void> = async () => undefined, journal: Journal = new DbJournal()): Promise<void> {
  localStorage.setItem("forta-chat:sessions", SESSIONS);
  localStorage.setItem("forta-chat:locale", "ru");
  const disk = new VaultDisk(localStorage, journal);
  await disk.create(VAULT, Date.now());
  await disk.removePlain();
  await run(disk);
}
/** localStorage as it still was on the disk when the app was killed. */
function killWith(entries: Record<string, string>): void {
  localStorage.clear();
  for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
}
const isSettled = async (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30))]);

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await Dexie.delete(VAULT_DB_NAME);
  localStorage.clear();
  resetVaultDisk(new DbJournal());
  resetCurrentVaultForTests();
  __resetBootSignalsForTests();
  vi.clearAllMocks();
});
afterEach(() => {
  h.isAndroid = true;
  delete window.electronAPI;
  vi.useRealTimers();
  vi.mocked(console.warn).mockRestore();
});

describe("the start without a PIN", () => {
  it("goes on at once, with none of the lock loaded, nothing done ahead of its turn and no database made", async () => {
    localStorage.setItem("forta-chat:sessions", SESSIONS);
    await passLock(warmUp);
    await noPinWasLost();
    expect([h.loaded, warmUp.mock.calls.length, reload.mock.calls.length]).toEqual([[], 0, 0]);
    expect({ ...localStorage }).toEqual({ "forta-chat:sessions": SESSIONS });
    expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(VAULT_DB_NAME);
  });

  it("Android may still believe in one, and hears of it once the chats are there: its answer would hold up the start", async () => {
    localStorage.setItem("forta-chat:sessions", SESSIONS);
    await passLock(warmUp);
    await noPinWasLost();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.setState).not.toHaveBeenCalled();
    signalChatsInteractive();
    await vi.waitFor(() => expect(h.setState).toHaveBeenCalledExactlyOnceWith({ pin: false, locked: false, accounts: null }));
  });

  it("where nobody is signed in the system hears of it at once: it may have to put back old files, for a vault that was not found", async () => {
    await passLock(warmUp);
    await vi.waitFor(() => expect(h.setState).toHaveBeenCalledOnce());
    h.isAndroid = false;
    const setLockState = vi.fn(async () => undefined);
    window.electronAPI = createElectronApiMock({ setLockState });
    await passLock(warmUp);
    await vi.waitFor(() => expect(setLockState).toHaveBeenCalledExactlyOnceWith({ pin: false, locked: false }));
    expect(h.setState).toHaveBeenCalledOnce();
  });

  it("a PIN that was set before the system has heard of none stays", async () => {
    localStorage.setItem("forta-chat:sessions", SESSIONS);
    await passLock(warmUp);
    setCurrentVault({} as Vault);
    signalChatsInteractive();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.setState).not.toHaveBeenCalled();
  });

  it("starts anew when another tab sets a PIN: the keys this page holds are plain copies", async () => {
    await passLock(warmUp);
    expect(reload).not.toHaveBeenCalled();
    pinSetInOtherTab();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("goes on when the database fails or does not answer: the app needs databases itself, and will say so", async () => {
    localStorage.setItem("forta-chat:sessions", SESSIONS);
    const recover = vi.spyOn(vaultDisk, "recover").mockRejectedValueOnce(new DOMException("broken", "UnknownError"));
    await passLock(warmUp);
    await noPinWasLost();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    recover.mockReturnValueOnce(new Promise(() => undefined));
    await passLock(warmUp);
    const waiting = noPinWasLost();
    await vi.advanceTimersByTimeAsync(10_000);
    await waiting;
    expect(reload).not.toHaveBeenCalled();
    recover.mockRestore();
  });

});

describe("after a kill that took a change back from localStorage", () => {
  it("a PIN that was confirmed is asked for: the app is never shown without it", async () => {
    await lastPage();
    killWith({ "forta-chat:sessions": SESSIONS });
    await passLock(warmUp); // not kept waiting: it cannot know yet
    expect(await isSettled(noPinWasLost())).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    expect(localStorage.getItem("forta-chat:vault")).toBe("{}");
    expect(localStorage.getItem("forta-chat:sessions")).toBeNull();
    expect(h.setState).not.toHaveBeenCalled(); // to Android there is a PIN all the time
  });

  it("the changed vault counts before the PIN is asked for", async () => {
    await lastPage((disk) => disk.commit(new Map([["forta-chat:vault", '{"new":1}']])));
    killWith({ ...Object.fromEntries(VAULT) });
    await passLock(warmUp);
    expect(localStorage.getItem("forta-chat:vault")).toBe('{"new":1}');
    expect([h.askPin.mock.calls.length, reload.mock.calls.length]).toEqual([1, 0]);
  });

  it("a PIN that was turned off in an app is not asked for: its file has the plain copies", async () => {
    await lastPage((disk) => disk.retire(new Map([["forta-chat:sessions", SESSIONS]])), resetVaultDisk(new TestJournal(null, undefined, true)));
    killWith({ ...Object.fromEntries(VAULT) });
    expect(await isSettled(passLock(warmUp))).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    expect([localStorage.getItem("forta-chat:vault"), localStorage.getItem("forta-chat:sessions")]).toEqual([null, SESSIONS]);
  });
});

describe("with new files for localStorage", () => {
  it("fills them and starts anew before anything of the app has read them", async () => {
    await lastPage((disk) => disk.saveSnapshot());
    killWith({});
    expect(await isSettled(passLock(warmUp))).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    expect(localStorage.getItem("forta-chat:locale")).toBe("ru");
    expect(localStorage.getItem("forta-chat:vault")).toBe("{}");
    expect(h.setState).not.toHaveBeenCalled();
  });
});

describe("the start with a PIN", () => {
  it("waits for the PIN, and meanwhile prepares what needs no account", async () => {
    await lastPage();
    let enter!: () => void;
    h.askPin.mockReturnValueOnce(new Promise<undefined>((resolve) => { enter = () => resolve(undefined); }));
    let isPast = false;
    const passing = passLock(warmUp).then(() => { isPast = true; });
    await vi.waitFor(() => expect(h.askPin).toHaveBeenCalledOnce());
    expect([warmUp.mock.calls.length, isPast]).toEqual([1, false]);
    enter();
    await passing;
    expect(isPast).toBe(true);
  });

  it("asks also when the database has failed: there is the other copy", async () => {
    await lastPage();
    vi.spyOn(vaultDisk, "recover").mockRejectedValueOnce(new DOMException("broken", "UnknownError"));
    await passLock(warmUp);
    expect(h.askPin).toHaveBeenCalledOnce();
  });

  it("does not go on when the lock fails", async () => {
    await lastPage();
    h.startLocked.mockRejectedValueOnce(new Error("no crypto"));
    await expect(passLock(warmUp)).rejects.toThrow("no crypto");
  });
});
