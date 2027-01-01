/**
 * Where secrets are kept that used to be plain localStorage entries: tokens,
 * drafts, the unsent queue, the own profile, hidden chats. Without a PIN this
 * is localStorage, under the same keys as always. With a PIN it is the vault.
 *
 * Which account a key belongs to follows from the key, so the callers did not
 * have to change what they pass.
 */
import { currentVault, isVaultOn } from "./current-vault";

const DRAFT_PREFIX = "bastyon-chat:draft:";
const OFFLINE_QUEUE = "bastyon-chat:offline-queue";

/** `<prefix><address>` */
const PER_ADDRESS = ["matrix_session:", "forta-chat-self-profile:", "forta-chat:hidden-chats:"] as const;

/** The key names a room, not an account: it is of the account that is open. */
const isOfOpenAccount = (key: string): boolean => key.startsWith(DRAFT_PREFIX) || key === OFFLINE_QUEUE;

/** Secrets that move into the vault when a PIN is set. */
export const isSecretKey = (key: string): boolean =>
  isOfOpenAccount(key) || PER_ADDRESS.some((prefix) => key.startsWith(prefix)) || SCOPE_KEYS.has(key);

/** Belong to whoever has unlocked the app, not to one account. */
export const SCOPE_KEYS: ReadonlySet<string> = new Set([
  "bastyon-chat:drafts",
  "bastyon-chat-share-data",
  "forta-chat:registration:mnemonic",
  "forta-chat:registration_pending",
  "forta-chat:registration_profile",
  "forta-chat:registration_phase",
]);

/** Accounts and tokens as an app without a PIN stores them: read by the session
 *  store, not through here. */
export const PLAIN_SESSIONS_KEY = "forta-chat:sessions";
export const PLAIN_ACTIVE_KEY = "forta-chat:activeAccount";
/** The one account of versions before several accounts were possible. */
export const LEGACY_AUTH_KEY = "forta-chat:auth";
/** Written by older versions and read by nobody: a Matrix token in plain text. */
const DEAD_TOKEN_KEY = "accessToken";
const PLAIN_KEYS = new Set([PLAIN_ACTIVE_KEY, PLAIN_SESSIONS_KEY, LEGACY_AUTH_KEY, DEAD_TOKEN_KEY]);

/** What a localStorage without a PIN holds and one with a PIN must not. */
export const isPlainSecret = (key: string): boolean => PLAIN_KEYS.has(key) || isSecretKey(key);

/** The account a secret belongs to; null when it belongs to none. */
export function secretOwner(key: string, openAccount: string | null): string | null {
  const prefix = PER_ADDRESS.find((p) => key.startsWith(p));
  if (prefix) return key.slice(prefix.length);
  return isOfOpenAccount(key) ? openAccount : null;
}

export const secretStorage = {
  getItem(key: string): string | null {
    if (!isVaultOn()) return localStorage.getItem(key);
    const vault = currentVault();
    if (!vault) return null;
    const owner = secretOwner(key, vault.active());
    // A draft whose account was not known when the PIN was set waits without one.
    return vault.get(owner, key) ?? (isOfOpenAccount(key) ? vault.get(null, key) : null);
  },

  setItem(key: string, value: string): void {
    if (!isVaultOn()) {
      localStorage.setItem(key, value);
      return;
    }
    const vault = currentVault();
    // Never to the plain storage: losing it is better than leaving it readable.
    if (!vault || vault.state === "locked") {
      console.warn("[secret-storage] a value was dropped: the app is locked");
      return;
    }
    vault.set(secretOwner(key, vault.active()), key, value);
  },

  removeItem(key: string): void {
    if (!isVaultOn()) {
      localStorage.removeItem(key);
      return;
    }
    const vault = currentVault();
    if (!vault || vault.state === "locked") return;
    vault.set(secretOwner(key, vault.active()), key, null);
    if (isOfOpenAccount(key)) vault.set(null, key, null);
  },

  /** Keys that start with `prefix`, of the open account and without one. */
  keys(prefix: string): string[] {
    if (!isVaultOn()) {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) keys.push(key);
      }
      return keys;
    }
    const vault = currentVault();
    if (!vault) return [];
    return [...new Set([...vault.keys(vault.active(), prefix), ...vault.keys(null, prefix)])];
  },
};
