/**
 * The vault this page runs with, or none. Kept apart from the vault itself so
 * that an app without a PIN never loads the cryptography: all it pays is one
 * localStorage read.
 */
import { shallowRef } from "vue";
import type { Vault } from "./vault";
import { VAULT_KEY, VAULT_PREFIX } from "./vault-keys";

let vault: Vault | null = null;
let sealed: boolean | null = null;

/** Changes when the vault was opened, locked or replaced: computed values that
 *  read accounts and keys from it depend on this. */
export const vaultRevision = shallowRef(0);
export const touchVault = (): void => { vaultRevision.value++; };

/** There is a vault at this moment, whatever this page has started with. */
export const isVaultStored = (): boolean => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(VAULT_KEY) !== null;
  } catch {
    return false;
  }
};

/** Secrets of this page live in a vault, whether or not it is open. */
export function isVaultOn(): boolean {
  sealed ??= isVaultStored();
  return sealed;
}

/** Null without a PIN, and before the vault of this page has been set. */
export const currentVault = (): Vault | null => vault;

export function setCurrentVault(next: Vault | null): void {
  vault = next;
  sealed = next !== null;
  touchVault();
}

export function clearStorageButVault(): void {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(VAULT_PREFIX)) localStorage.removeItem(key);
  }
}

/** @internal For tests: look at the storage again. */
export function resetCurrentVaultForTests(): void {
  vault = null;
  sealed = null;
}
