/** A browser page with two accounts and a PIN, for the tests of the lock and of hidden chats. */
import { vi } from "vitest";
import { setAppLocked } from "@/shared/lib/app-lock";
import { parseAttempts, type AttemptState } from "@/shared/lib/app-lock/attempts";
import type { NativeLockState } from "@/shared/lib/app-lock/lock-plugin";
import type { LockPlatform } from "@/shared/lib/app-lock/lock-platform";
import { bindHiddenChats, hideChats } from "@/shared/lib/hidden-chats";
import {
  MAIN_PIN,
  SEPARATE_PIN,
  TEST_ITERATIONS,
  resetVaultDisk,
  testAccount,
} from "@/shared/lib/vault/__tests__/test-storage";
import { currentVault, resetCurrentVaultForTests, setCurrentVault } from "@/shared/lib/vault/current-vault";
import { noDeviceKey } from "@/shared/lib/vault/device-key";
import { createVault } from "@/shared/lib/vault/migration";
import { Vault } from "@/shared/lib/vault/vault";
import { vaultDisk } from "@/shared/lib/vault/vault-disk";

export { MAIN_PIN, SEPARATE_PIN };
export const ANNA = testAccount(1);
export const WORK = testAccount(2);
export const WRONG_PIN = "161803";

/** What the system under the page remembers. */
export class TestPlatform implements LockPlatform {
  deviceKeys = [noDeviceKey];
  now = 1_000_000;
  states: NativeLockState[] = [];
  uncovered = 0;
  erased = 0;
  tries: AttemptState | null = null;
  ticket: string | null = null;
  /** Electron and Android have a place for a ticket, a browser has none. */
  hasTicketPlace = true;

  attempts = {
    clock: async () => ({ now: this.now, boot: 1 }),
    read: async () => this.tries && parseAttempts(JSON.stringify(this.tries)),
    write: async (state: AttemptState | null) => { this.tries = state; },
  };
  setState = async (state: NativeLockState): Promise<void> => { this.states.push(state); };
  away = async (): Promise<null> => null;
  isWaited = false;
  isCallWaiting = async (): Promise<boolean> => this.isWaited;
  uncover = async (): Promise<void> => { this.uncovered++; };
  putTicket = async (ticket: string): Promise<boolean> => {
    if (this.hasTicketPlace) this.ticket = ticket;
    return this.hasTicketPlace;
  };
  takeTicket = async (): Promise<string | null> => {
    const { ticket } = this;
    this.ticket = null;
    return ticket;
  };
  erase = async (): Promise<boolean> => {
    this.erased++;
    return true;
  };

  reset(): void {
    Object.assign(this, {
      states: [], uncovered: 0, erased: 0, tries: null, ticket: null, hasTicketPlace: true, deviceKeys: [noDeviceKey],
      isWaited: false,
    });
  }
}

/** Two accounts as they are stored without a PIN. */
export function seedAccounts(accounts = [ANNA, WORK]): void {
  localStorage.clear();
  sessionStorage.clear();
  resetVaultDisk();
  resetCurrentVaultForTests();
  setAppLocked(false);
  document.documentElement.className = "";
  localStorage.setItem("forta-chat:sessions", JSON.stringify(accounts.map((a, i) => ({ ...a, addedAt: i + 1 }))));
  localStorage.setItem("forta-chat:activeAccount", JSON.stringify(accounts[0].address));
}

/** The same with a PIN, open; `separate`: the second account has one of its own. */
export async function seedWithPin({ separate = false } = {}): Promise<Vault> {
  seedAccounts();
  const vault = await createVault(
    { pin: MAIN_PIN, disk: vaultDisk, devices: [noDeviceKey], iterations: TEST_ITERATIONS },
    setCurrentVault,
  );
  if (separate) await vault.setSeparatePin(MAIN_PIN, WORK.address, SEPARATE_PIN);
  return vault;
}

/** The page has gone; what it leaves behind stays. */
export function closePage(): void {
  resetCurrentVaultForTests();
  setAppLocked(false);
  document.documentElement.className = "";
}

/** The page starts anew and is opened with this PIN. */
export async function reopenWith(pin: string): Promise<void> {
  await currentVault()?.flush();
  closePage();
  const vault = await opened(pin);
  setCurrentVault(vault);
}

/** What `pin` opens, for another tab or a look at what is stored. */
export async function opened(pin: string): Promise<Vault> {
  const vault = new Vault(vaultDisk, () => noDeviceKey);
  await vault.unlock(pin);
  return vault;
}

/** The second account under its own PIN; the main one has hidden these of its chats. */
export async function seedUnderSeparatePin(absentChats: string[]): Promise<void> {
  await seedWithPin({ separate: true });
  bindHiddenChats(WORK.address);
  hideChats(absentChats);
  await reopenWith(SEPARATE_PIN);
  bindHiddenChats(WORK.address); // an auth store of the test may have followed the vault to nobody
}

export const isHidden = (): boolean => document.documentElement.classList.contains("app-locked");
export const stubReload = () => vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
