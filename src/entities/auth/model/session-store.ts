import { currentVault, isVaultOn } from "@/shared/lib/vault";
import type { StoredSession } from "./session-manager";

const SESSIONS_KEY = "forta-chat:sessions";
const ACTIVE_KEY = "forta-chat:activeAccount";
/** The entry of an account's vault record that holds what is not the key. */
const SESSION_VALUE = "session";

export type SessionDetails = Pick<StoredSession, "accessToken" | "homeserverUrl" | "syncToken">;

/** Where the signed-in accounts are kept: localStorage, or the vault once a PIN
 *  is set. With a PIN only the accounts it opens are in here. */
export interface SessionStore {
  read(): StoredSession[];
  add(session: StoredSession): void;
  update(address: string, details: SessionDetails): void;
  remove(address: string): void;
  readActive(): string | null;
  writeActive(address: string | null): void;
}

function parse<T>(raw: string | null, otherwise: T): T {
  if (!raw) return otherwise;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return otherwise;
  }
}

const plain: SessionStore = {
  read: () => parse<StoredSession[]>(localStorage.getItem(SESSIONS_KEY), []),
  add(session) {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify([...plain.read(), session]));
  },
  update(address, details) {
    const sessions = plain.read();
    const session = sessions.find((s) => s.address === address);
    // Also when a PIN was set in another tab: the list is gone from here, and
    // writing it again would put the keys back in plain text.
    if (!session) return;
    Object.assign(session, details);
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
  },
  remove(address) {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(plain.read().filter((s) => s.address !== address)));
  },
  readActive: () => parse<string | null>(localStorage.getItem(ACTIVE_KEY), null),
  writeActive(address) {
    if (address === null) localStorage.removeItem(ACTIVE_KEY);
    else localStorage.setItem(ACTIVE_KEY, JSON.stringify(address));
  },
};

const inVault: SessionStore = {
  read: () => {
    const vault = currentVault();
    return (vault?.accounts() ?? []).map(({ address, privateKey, addedAt }) => ({
      ...parse<SessionDetails>(vault!.get(address, SESSION_VALUE), {}),
      address,
      privateKey,
      addedAt,
    }));
  },
  add({ address, privateKey, addedAt }) {
    currentVault()?.addAccount(address, privateKey, addedAt);
  },
  update(address, details) {
    const vault = currentVault();
    const stored = parse<SessionDetails>(vault?.get(address, SESSION_VALUE) ?? null, {});
    vault?.set(address, SESSION_VALUE, JSON.stringify({ ...stored, ...details }));
  },
  remove(address) {
    currentVault()?.removeAccount(address);
  },
  readActive: () => currentVault()?.active() ?? null,
  writeActive(address) {
    if (address !== null) currentVault()?.setActive(address);
  },
};

export const sessionStore = (): SessionStore => (isVaultOn() ? inVault : plain);
