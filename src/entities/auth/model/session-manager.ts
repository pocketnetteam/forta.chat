import { currentVault, isVaultOn, vaultDisk } from "@/shared/lib/vault";
import { sessionStore } from "./session-store";

export interface StoredSession {
  address: string;
  privateKey: string;
  addedAt: number;
  accessToken?: string;
  homeserverUrl?: string;
  syncToken?: string;
}

const SESSIONS_KEY = "forta-chat:sessions";
const ACTIVE_KEY = "forta-chat:activeAccount";
const OLD_AUTH_KEY = "forta-chat:auth";
const MAX_ACCOUNTS = 5;

export class SessionManager {
  /**
   * Migrates singleton `forta-chat:auth` to multi-account format.
   * Idempotent: skips if sessions already exist, or if old auth is missing/has null address.
   */
  migrate(): void {
    // With a PIN the old entry goes into the vault instead (absorbLeftovers).
    if (isVaultOn()) return;

    // Skip if already migrated
    const existingSessions = localStorage.getItem(SESSIONS_KEY);
    if (existingSessions) return;

    const raw = localStorage.getItem(OLD_AUTH_KEY);
    if (!raw) return;

    let oldAuth: { address: string | null; privateKey: string };
    try {
      oldAuth = JSON.parse(raw);
    } catch {
      return;
    }

    if (!oldAuth.address) return;

    const session: StoredSession = {
      address: oldAuth.address,
      privateKey: oldAuth.privateKey,
      addedAt: Date.now(),
    };

    localStorage.setItem(SESSIONS_KEY, JSON.stringify([session]));
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(oldAuth.address));
    localStorage.removeItem(OLD_AUTH_KEY);
  }

  /** With a PIN: the accounts it opens. `privateKey` is empty while the app is locked. */
  getSessions(): StoredSession[] {
    return sessionStore().read();
  }

  getActiveAddress(): string | null {
    return sessionStore().readActive();
  }

  getSession(address: string): StoredSession | null {
    const sessions = this.getSessions();
    return sessions.find((s) => s.address === address) ?? null;
  }

  /**
   * Appends a session to the list. Does not change the active account — callers
   * must call `setActive` when the new session should become current (e.g. login
   * via `setAuthData`), or leave active unchanged so `switchAccount` can run a
   * full Matrix/Dexie teardown (add-account flow).
   */
  addSession(address: string, privateKey: string): void {
    const sessions = this.getSessions();

    // Skip duplicates
    if (sessions.some((s) => s.address === address)) return;

    if (sessions.length >= MAX_ACCOUNTS) {
      throw new Error(
        `Maximum of ${MAX_ACCOUNTS} accounts reached`,
      );
    }

    sessionStore().add({ address, privateKey, addedAt: Date.now() });
  }

  /** After a change of the accounts. With a PIN they are encrypted and written in the
   *  background: resolves when they are on disk, rejects when they could not be written. */
  async saved(): Promise<void> {
    await (currentVault()?.flush() ?? vaultDisk.followPlain());
  }

  removeSession(address: string): void {
    const store = sessionStore();
    const active = store.readActive();
    store.remove(address);
    if (active === address) store.writeActive(store.read()[0]?.address ?? null);
  }

  setActive(address: string): void {
    const sessions = this.getSessions();
    if (!sessions.some((s) => s.address === address)) {
      throw new Error(`Unknown session address: ${address}`);
    }
    sessionStore().writeActive(address);
  }

  updateSyncToken(address: string, token: string): void {
    sessionStore().update(address, { syncToken: token });
  }

  updateConnectionInfo(
    address: string,
    accessToken: string,
    homeserverUrl: string,
  ): void {
    sessionStore().update(address, { accessToken, homeserverUrl });
  }
}
