// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAllDrafts, getDraft, saveDraft, _resetMigration } from "../../drafts";
import { enqueue, getQueue } from "../../offline-queue";
import { consumeShareData, saveShareData } from "../../share-target";
import { loadMnemonic, saveMnemonic, MNEMONIC_STORAGE_KEY } from "@/entities/auth/lib/mnemonic-storage";
import { SessionManager } from "@/entities/auth/model/session-manager";
import { readSelfProfile, writeSelfProfile } from "@/entities/auth/lib/self-profile-cache";
import { readCachedMatrixSession, writeCachedMatrixSession } from "@/entities/matrix/model/matrix-session-cache";
import { resolveCachedRoomsAddress } from "@/entities/chat/model/cached-rooms-address";
import { resetCurrentVaultForTests, secretStorage, setCurrentVault } from "..";
import { noDeviceKey } from "../device-key";
import { createVault, dissolveVault } from "../migration";
import { Vault } from "../vault";
import { vaultDisk } from "../vault-disk";
import { MAIN_PIN, SEPARATE_PIN, TEST_ITERATIONS, resetVaultDisk, testAccount } from "./test-storage";

const A = testAccount(1);
const B = testAccount(2);
const profile = (address: string, name: string) => ({
  address, name, about: "", image: "", site: "", language: "", localEditedAt: 0, syncedAt: 0,
});

/** Write one of every secret the way the app does. */
function useTheApp(): void {
  const manager = new SessionManager();
  manager.addSession(A.address, A.privateKey);
  manager.addSession(B.address, B.privateKey);
  manager.setActive(A.address);
  manager.updateConnectionInfo(A.address, "syt_connection", "https://hs");
  manager.updateSyncToken(A.address, "sync_123");
  for (const { address } of [A, B]) {
    writeCachedMatrixSession(address, { userId: "@u:s", accessToken: `syt_${address}`, deviceId: "DEV" });
    writeSelfProfile(profile(address, `Name of ${address}`));
  }
  saveDraft("!room:s", "draft words");
  enqueue({ id: "1", roomId: "!room:s", content: "queued words", timestamp: 1 });
  saveShareData({ text: "shared words" });
}

/** And read everything back the same way. */
function expectEverything(): void {
  const manager = new SessionManager();
  expect(manager.getSessions().map((s) => [s.address, s.privateKey])).toEqual([
    [A.address, A.privateKey], [B.address, B.privateKey],
  ]);
  expect(manager.getActiveAddress()).toBe(A.address);
  expect(resolveCachedRoomsAddress()).toBe(A.address);
  expect(manager.getSession(A.address)).toMatchObject({
    accessToken: "syt_connection", homeserverUrl: "https://hs", syncToken: "sync_123",
  });
  for (const { address } of [A, B]) {
    expect(readCachedMatrixSession(address)?.accessToken).toBe(`syt_${address}`);
    expect(readSelfProfile(address)?.name).toBe(`Name of ${address}`);
  }
  expect(getDraft("!room:s")).toBe("draft words");
  expect(getQueue().map((m) => m.content)).toEqual(["queued words"]);
}

const everythingStored = (): string =>
  [localStorage, sessionStorage].flatMap((s) => Object.keys(s).map((k) => `${k}=${s.getItem(k)}`)).join("\n");

const SECRETS = [A.privateKey, B.privateKey, "syt_", "sync_123", "Name of", "draft words", "queued words", "shared words"];

const setPin = () => createVault(
  { pin: MAIN_PIN, disk: vaultDisk, devices: [noDeviceKey], iterations: TEST_ITERATIONS },
  setCurrentVault,
);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetVaultDisk();
  resetCurrentVaultForTests();
  _resetMigration();
});

describe("secrets of the app", () => {
  it("stay in localStorage without a PIN", () => {
    useTheApp();
    expectEverything();
    expect(localStorage.getItem("bastyon-chat:draft:!room:s")).toBe("draft words");
    expect(JSON.parse(localStorage.getItem("forta-chat:sessions")!)).toHaveLength(2);
  });

  it("move into the vault with a PIN, stay usable, and come back without it", async () => {
    useTheApp();
    const vault = await setPin();
    for (const secret of SECRETS) expect(everythingStored()).not.toContain(secret);
    expectEverything();
    expect(consumeShareData()).toEqual({ text: "shared words" });
    expect(consumeShareData()).toBeNull();

    await dissolveVault(vault, vaultDisk, () => setCurrentVault(null));
    expectEverything();
    expect(Object.keys(localStorage).filter((key) => key.includes("vault"))).toEqual(["forta-chat:vault-turn", "forta-chat:vault-mark"]);
  });

  it("written with a PIN never touch plain storage", async () => {
    const vault = await setPin();
    useTheApp();
    saveMnemonic("abandon ability able about above absent");
    await vault.flush();
    for (const secret of [...SECRETS, "abandon"]) expect(everythingStored()).not.toContain(secret);
    expect(loadMnemonic()).toBe("abandon ability able about above absent");
    expectEverything();
  });

  it("does not leave a recovery phrase behind in localStorage when the PIN is removed", async () => {
    useTheApp();
    const vault = await setPin();
    saveMnemonic("abandon ability able about above absent");
    await dissolveVault(vault, vaultDisk, () => setCurrentVault(null));
    expect(everythingStored()).not.toContain("abandon");
    expect(localStorage.getItem(MNEMONIC_STORAGE_KEY)).toBeNull();
  });

  it("are neither read nor written in plain text before the PIN is entered", async () => {
    useTheApp();
    await setPin();
    // The next start: a vault on the disk, nothing opened yet.
    resetCurrentVaultForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const before = everythingStored();
    expect(new SessionManager().getSessions()).toEqual([]);
    expect(new SessionManager().getActiveAddress()).toBeNull();
    expect(resolveCachedRoomsAddress()).toBeNull();
    expect(getDraft("!room:s")).toBe("");
    saveDraft("!room:s", "typed while locked");
    new SessionManager().addSession("P3", "3".repeat(64));
    expect(everythingStored()).toBe(before);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("typed while locked");
    warn.mockRestore();
  });

  it("belong to the open account: another one does not see its drafts, and signing out leaves them", async () => {
    useTheApp();
    await setPin();
    const manager = new SessionManager();
    manager.setActive(B.address);
    expect(getDraft("!room:s")).toBe("");
    saveDraft("!room:s", "draft of B");
    clearAllDrafts();
    expect(getDraft("!room:s")).toBe("");
    manager.setActive(A.address);
    expect(getDraft("!room:s")).toBe("draft words");
  });

  it("of other accounts are out of reach under the separate PIN", async () => {
    useTheApp();
    const vault = await setPin();
    await vault.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    await vault.flush();
    const next = new Vault(vaultDisk, () => noDeviceKey);
    await next.unlock(SEPARATE_PIN);
    setCurrentVault(next);
    const manager = new SessionManager();
    expect(manager.getSessions().map((s) => s.address)).toEqual([B.address]);
    expect(manager.getSession(A.address)).toBeNull();
    expect(() => manager.setActive(A.address)).toThrow("Unknown session address");
    expect(readCachedMatrixSession(A.address)).toBeNull();
    expect(readSelfProfile(A.address)).toBeNull();
    expect(getDraft("!room:s")).toBe("");
    expect(getQueue()).toEqual([]);
    expect(consumeShareData()).toBeNull();
    expect(secretStorage.keys("forta-chat-self-profile:")).toEqual([`forta-chat-self-profile:${B.address}`]);
  });
});

describe("the list of accounts", () => {
  it("works the same with a PIN: no duplicates, at most five, the next one opens after a sign-out", async () => {
    const vault = await setPin();
    const manager = new SessionManager();
    const accounts = [1, 2, 3, 4, 5].map(testAccount);
    for (const a of accounts) manager.addSession(a.address, a.privateKey);
    manager.addSession(accounts[0].address, accounts[0].privateKey);
    expect(manager.getSessions()).toHaveLength(5);
    expect(() => manager.addSession("P6", "6".repeat(64))).toThrow("Maximum of 5 accounts reached");
    manager.setActive(accounts[2].address);
    manager.removeSession(accounts[2].address);
    expect(manager.getActiveAddress()).toBe(manager.getSessions()[0].address);
    await vault.flush();
    const next = new Vault(vaultDisk, () => noDeviceKey);
    await next.unlock(MAIN_PIN);
    expect(next.accounts()).toHaveLength(4);
  });

  it("does not come back in plain text from a tab that did not notice the PIN", () => {
    const manager = new SessionManager();
    manager.addSession(A.address, A.privateKey);
    // Another tab has set a PIN and removed the plain list.
    localStorage.removeItem("forta-chat:sessions");
    manager.updateSyncToken(A.address, "s2");
    expect(localStorage.getItem("forta-chat:sessions")).toBeNull();
  });
});
