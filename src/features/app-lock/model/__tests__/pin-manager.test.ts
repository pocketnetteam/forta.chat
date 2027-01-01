// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  auth: { registrationPending: false, syncSessionsFromStorage: vi.fn() },
  rooms: [] as Array<{ id: string }>,
}));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/call", () => ({ useCallStore: () => ({ hasLiveCall: false }) }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ rooms: h.rooms }) }));
vi.mock("@/shared/lib/vault/crypto", async (original) => ({
  ...(await original<typeof import("@/shared/lib/vault/crypto")>()),
  calibrateIterations: async () => 10,
}));

import { MNEMONIC_STORAGE_KEY as PHRASE_KEY, loadMnemonic } from "@/entities/auth/lib/mnemonic-storage";
import { currentVault, isVaultOn, setCurrentVault, vaultDisk, vaultRevision } from "@/shared/lib/vault";
import { testAccount } from "@/shared/lib/vault/__tests__/test-storage";
import {
  changePin,
  checkPin,
  dropPinWithoutAccounts,
  removeAccountPin,
  setAccountPin,
  setFirstPin,
  turnPinOff,
} from "../pin-manager";
import {
  ANNA,
  MAIN_PIN,
  SEPARATE_PIN,
  WORK,
  WRONG_PIN,
  opened,
  seedAccounts,
  seedWithPin,
  stubReload,
} from "@/test-utils/locked-app";

const NEW_PIN = "602214";
/** What `pin` opens at the next start. */
async function opens(pin: string): Promise<string[] | null> {
  const vault = await opened(pin);
  return vault.state === "open" ? vault.accounts().map((a) => a.address) : null;
}
const everything = (): string => JSON.stringify(Object.entries({ ...localStorage, ...sessionStorage }));

beforeEach(async () => {
  h.platform.reset();
  h.auth.registrationPending = false;
  h.rooms = [];
  vi.clearAllMocks();
});

describe("setting the first PIN", () => {
  it("takes every key out of plain storage and opens all accounts with the PIN", async () => {
    seedAccounts();
    await setFirstPin(MAIN_PIN);
    for (const secret of [ANNA.privateKey, WORK.privateKey, MAIN_PIN]) expect(everything()).not.toContain(secret);
    expect(await opens(MAIN_PIN)).toEqual([ANNA.address, WORK.address]);
    expect(h.auth.syncSessionsFromStorage).toHaveBeenCalled();
    expect(h.platform.states.at(-1)).toMatchObject({ pin: true, locked: false });
  });

  it("files a draft under the open account only when its room is one of that account", async () => {
    seedAccounts();
    h.rooms = [{ id: "!mine:s" }];
    localStorage.setItem("bastyon-chat:draft:!mine:s", "for Anna");
    localStorage.setItem("bastyon-chat:draft:!other:s", "from the other account");
    await setFirstPin(MAIN_PIN);
    const vault = currentVault()!;
    expect(vault.get(ANNA.address, "bastyon-chat:draft:!mine:s")).toBe("for Anna");
    expect(vault.get(ANNA.address, "bastyon-chat:draft:!other:s")).toBeNull();
    expect(vault.get(null, "bastyon-chat:draft:!other:s")).toBe("from the other account");
  });

  it("is not possible while a registration needs its key every few seconds", async () => {
    seedAccounts();
    h.auth.registrationPending = true;
    await expect(setFirstPin(MAIN_PIN)).rejects.toThrow();
    expect([isVaultOn(), everything().includes(ANNA.privateKey)]).toEqual([false, true]);
  });
});

describe("the recovery phrase of an account that is just being made", () => {
  it("goes into the vault and back to the memory of the session, never to localStorage", async () => {
    seedAccounts();
    sessionStorage.setItem(PHRASE_KEY, "abandon ability able");
    await setFirstPin(MAIN_PIN);
    expect([loadMnemonic(), sessionStorage.getItem(PHRASE_KEY)]).toEqual(["abandon ability able", null]);
    await currentVault()!.flush();
    expect(everything()).not.toContain("abandon");
    expect(await turnPinOff(MAIN_PIN)).toEqual({ kind: "done" });
    expect([sessionStorage.getItem(PHRASE_KEY), localStorage.getItem(PHRASE_KEY)]).toEqual(["abandon ability able", null]);
  });

  it("stays where it was when the PIN could not be set", async () => {
    seedAccounts();
    sessionStorage.setItem(PHRASE_KEY, "abandon ability able");
    vi.spyOn(vaultDisk, "create").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    await expect(setFirstPin(MAIN_PIN)).rejects.toThrow();
    expect([isVaultOn(), sessionStorage.getItem(PHRASE_KEY)]).toEqual([false, "abandon ability able"]);
  });
});

describe("changing PINs", () => {
  beforeEach(() => seedWithPin().then(() => undefined));

  it("needs the current one, and the old one opens nothing afterwards", async () => {
    expect(await changePin(WRONG_PIN, NEW_PIN)).toEqual({ kind: "wrong", waitMs: 0 });
    expect(await opens(NEW_PIN)).toBeNull();
    expect(await changePin(MAIN_PIN, NEW_PIN)).toEqual({ kind: "done" });
    expect([await opens(MAIN_PIN), await opens(NEW_PIN)]).toEqual([null, [ANNA.address, WORK.address]]);
  });

  it("a separate PIN opens one account, needs the main PIN, and must differ from it", async () => {
    const revision = vaultRevision.value;
    expect(await setAccountPin(WRONG_PIN, WORK.address, SEPARATE_PIN)).toMatchObject({ kind: "wrong" });
    expect(await setAccountPin(MAIN_PIN, WORK.address, MAIN_PIN)).toEqual({ kind: "taken" });
    expect(vaultRevision.value).toBe(revision);
    expect(await setAccountPin(MAIN_PIN, WORK.address, SEPARATE_PIN)).toEqual({ kind: "done" });
    expect(vaultRevision.value).toBeGreaterThan(revision); // the settings page looks again
    expect([await opens(SEPARATE_PIN), await opens(MAIN_PIN)]).toEqual([[WORK.address], [ANNA.address, WORK.address]]);

    // Another account instead, with the same PIN: the first one is closed to it.
    expect(await setAccountPin(MAIN_PIN, ANNA.address, SEPARATE_PIN)).toEqual({ kind: "done" });
    expect(await opens(SEPARATE_PIN)).toEqual([ANNA.address]);

    expect(await removeAccountPin(SEPARATE_PIN)).toMatchObject({ kind: "wrong" });
    expect(await removeAccountPin(MAIN_PIN)).toEqual({ kind: "done" });
    expect([await opens(SEPARATE_PIN), await opens(MAIN_PIN)]).toEqual([null, [ANNA.address, WORK.address]]);
  });

  it("wrong entries count together with those on the lock screen", async () => {
    for (let i = 0; i < 4; i++) await checkPin(WRONG_PIN);
    expect(await turnPinOff(WRONG_PIN)).toEqual({ kind: "wrong", waitMs: 30_000 });
    expect(await changePin(MAIN_PIN, NEW_PIN)).toEqual({ kind: "wait", waitMs: 30_000 });
    h.platform.now += 30_000;
    expect(await checkPin(MAIN_PIN)).toEqual({ kind: "done" });
  });

  it("a right PIN costs no try, also when the change behind it fails", async () => {
    const write = localStorage.setItem.bind(localStorage);
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    await expect(changePin(MAIN_PIN, NEW_PIN)).rejects.toThrow();
    full.mockImplementation(write);
    expect(h.platform.tries).toBeNull();
    expect(await opens(MAIN_PIN)).toEqual([ANNA.address, WORK.address]);
  });
});

describe("under the separate PIN", () => {
  beforeEach(async () => {
    await (await seedWithPin({ separate: true })).flush();
    setCurrentVault(await opened(SEPARATE_PIN));
  });

  it("the main PIN is as wrong as any other, and nothing about the other accounts can be changed", async () => {
    expect(await checkPin(MAIN_PIN)).toMatchObject({ kind: "wrong" });
    expect(await setAccountPin(MAIN_PIN, WORK.address, NEW_PIN)).toMatchObject({ kind: "wrong" });
    expect(await removeAccountPin(MAIN_PIN)).toMatchObject({ kind: "wrong" });
    expect(await opens(MAIN_PIN)).toEqual([ANNA.address, WORK.address]);
  });

  it("it can be changed, but trying new PINs until one is refused costs tries like guessing", async () => {
    for (let i = 0; i < 4; i++) expect(await changePin(SEPARATE_PIN, MAIN_PIN)).toEqual({ kind: "taken" });
    expect(await changePin(SEPARATE_PIN, MAIN_PIN)).toEqual({ kind: "taken" });
    expect(await changePin(SEPARATE_PIN, NEW_PIN)).toEqual({ kind: "wait", waitMs: 30_000 });
    h.platform.now += 30_000;
    expect(await changePin(SEPARATE_PIN, NEW_PIN)).toEqual({ kind: "done" });
    expect([await opens(NEW_PIN), await opens(MAIN_PIN)]).toEqual([[WORK.address], [ANNA.address, WORK.address]]);
  });

  it("signing out of the only account there keeps the PIN: there may be others", async () => {
    currentVault()!.removeAccount(WORK.address);
    await currentVault()!.flush();
    await dropPinWithoutAccounts();
    expect([isVaultOn(), await opens(MAIN_PIN)]).toEqual([true, [ANNA.address]]);
  });
});

describe("removing the PIN", () => {
  beforeEach(() => seedWithPin({ separate: true }).then(() => undefined));

  it("needs it, and brings the keys back to where they are without one", async () => {
    expect(await turnPinOff(SEPARATE_PIN)).toMatchObject({ kind: "wrong" });
    expect(isVaultOn()).toBe(true);
    expect(await turnPinOff(MAIN_PIN)).toEqual({ kind: "done" });
    expect(isVaultOn()).toBe(false);
    const sessions = JSON.parse(localStorage.getItem("forta-chat:sessions")!) as unknown[];
    expect(sessions).toMatchObject([ANNA, WORK]);
    expect(Object.keys(localStorage).filter((key) => key.includes("vault"))).toEqual(["forta-chat:vault-turn", "forta-chat:vault-mark"]);
    expect(h.platform.states.at(-1)).toEqual({ pin: false, locked: false, accounts: null });
    expect(h.platform.tries).toBeNull();
  });

  it("goes by itself with the last account", async () => {
    await dropPinWithoutAccounts();
    expect(isVaultOn()).toBe(true);
    for (const { address } of [ANNA, WORK]) currentVault()!.removeAccount(address);
    await dropPinWithoutAccounts();
    expect([isVaultOn(), localStorage.getItem("forta-chat:vault")]).toEqual([false, null]);
  });

  it("does not go when somebody has just signed in in another tab", async () => {
    const reload = stubReload();
    const NEW = testAccount(3);
    const other = await opened(MAIN_PIN);
    other.addAccount(NEW.address, NEW.privateKey, 9);
    await other.flush();
    for (const { address } of [ANNA, WORK]) currentVault()!.removeAccount(address);
    await dropPinWithoutAccounts();
    expect(reload).toHaveBeenCalledOnce(); // with the lock screen, and that account behind it
    expect([isVaultOn(), await opens(MAIN_PIN)]).toEqual([true, [NEW.address]]);
    reload.mockRestore();
  });
});
