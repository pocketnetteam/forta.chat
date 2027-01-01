/**
 * The names under which the vault is stored. Apart from vault-format.ts, so that
 * a page without a PIN does not load the cryptography for them.
 */

/** Everything of the vault starts like this. */
export const VAULT_PREFIX = "forta-chat:vault";
export const VAULT_KEY = VAULT_PREFIX;
/** One record per account: tokens, drafts, hidden chats. */
export const VAULT_DATA_PREFIX = `${VAULT_PREFIX}-data:`;
/** Wrong PINs, where the system under the page has no better place for them. */
export const VAULT_TRIES_KEY = `${VAULT_PREFIX}-tries`;
/** A number that grows with every change, so that the newer of two copies is known. */
export const VAULT_TURN_KEY = `${VAULT_PREFIX}-turn`;

// Only in localStorage, about its own state (see vault-disk.ts):

/** The last change of the vault's state that localStorage has seen. */
export const VAULT_MARK_KEY = `${VAULT_PREFIX}-mark`;
/** `wanted`: the files of localStorage may still show what was removed from it.
 *  `done:<time>`: they have been replaced. */
export const RENEWAL_KEY = `${VAULT_PREFIX}-renewal`;

export type PlainStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export function storageKeys(storage: PlainStorage, prefix = ""): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}
