/**
 * Growing delays after wrong PINs. One counter for every place that asks for a
 * PIN, kept on disk, so neither a restart nor going to the settings instead of
 * the lock screen gives extra tries.
 *
 * A right PIN does not clear the counter: whoever knows the separate PIN could
 * otherwise type it after every few guesses at the main one. Instead one wrong
 * entry is forgiven every hour, the same for both PINs, so that nothing here
 * shows which of them was typed. Whoever never stops gets one try an hour.
 */
import { vaultDisk } from "@/shared/lib/vault/vault-disk";
import { VAULT_TRIES_KEY } from "@/shared/lib/vault/vault-keys";
import { withVaultLock } from "@/shared/lib/vault/web-lock";

const FREE_TRIES = 4;
const MINUTE = 60_000;
const DELAYS_MS = [30_000, MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE];
const FORGIVEN_EVERY_MS = 60 * MINUTE;

export interface AttemptState {
  /** Wrong entries that count, as of `at`. */
  fails: number;
  /** Clock time of the last wrong entry. */
  at: number;
  boot: number;
}

export interface LockClock {
  now: number;
  /** Changes when `now` starts again from zero (Android: the boot count). */
  boot: number;
}

export interface AttemptStore {
  clock(): Promise<LockClock>;
  read(): Promise<AttemptState | null>;
  write(state: AttemptState | null): Promise<void>;
}

/** How long to wait after the wrong entry number `fails`. */
export const delayAfter = (fails: number): number =>
  fails <= FREE_TRIES ? 0 : DELAYS_MS[Math.min(fails - FREE_TRIES, DELAYS_MS.length) - 1];

const isComparable = (state: AttemptState, clock: LockClock): boolean =>
  state.boot === clock.boot && clock.now >= state.at;

export const waitLeft = (state: AttemptState | null, clock: LockClock): number =>
  state ? Math.max(0, delayAfter(state.fails) - (clock.now - state.at)) : 0;

const failsLeft = (state: AttemptState | null, clock: LockClock): number =>
  state ? Math.max(0, state.fails - Math.floor((clock.now - state.at) / FORGIVEN_EVERY_MS)) : 0;

export class PinAttempts {
  constructor(private readonly store: AttemptStore) {}

  /** Milliseconds until a PIN may be entered again. */
  async wait(): Promise<number> {
    const { state, clock } = await this.load();
    return waitLeft(state, clock);
  }

  /** Count an entry as wrong before it is checked, so that killing the app
   *  during the check does not make it free. The result takes it back. */
  async begin(): Promise<{ passed: () => Promise<void> }> {
    const { state, clock } = await this.load();
    await this.store.write({ fails: failsLeft(state, clock) + 1, at: clock.now, boot: clock.boot });
    return { passed: () => this.store.write(state) };
  }

  /** After a restart of the phone, or with the clock turned back, the time that
   *  has passed is unknown: the whole delay starts again. */
  private async load(): Promise<{ state: AttemptState | null; clock: LockClock }> {
    const [stored, clock] = await Promise.all([this.store.read(), this.store.clock()]);
    if (!stored || isComparable(stored, clock)) return { state: stored, clock };
    const state = { fails: stored.fails, at: clock.now, boot: clock.boot };
    await this.store.write(state);
    return { state, clock };
  }
}

export function parseAttempts(raw: string | null): AttemptState | null {
  try {
    const { fails, at, boot } = JSON.parse(raw ?? "null") ?? {};
    return [fails, at, boot].every((n) => typeof n === "number" && Number.isFinite(n)) && fails > 0
      ? { fails, at, boot }
      : null;
  } catch {
    return null;
  }
}

/** What the disk did not take. A full disk must not keep the user out. */
let unwritten: { state: AttemptState | null } | null = null;

/** Browser and desktop: the clock of the computer is all there is. */
export const webAttemptStore: AttemptStore = {
  clock: async () => ({ now: Date.now(), boot: 0 }),
  read: async () => (unwritten ? unwritten.state : parseAttempts(vaultDisk.getItem(VAULT_TRIES_KEY))),
  // On the disk before the PIN is checked: killing the browser must not take it back.
  async write(state) {
    unwritten = { state };
    try {
      await withVaultLock(async () => {
        await vaultDisk.catchUp();
        await vaultDisk.commit(new Map([[VAULT_TRIES_KEY, state && JSON.stringify(state)]]));
      });
      unwritten = null;
    } catch (error) {
      console.warn("[app-lock] a PIN entry could not be counted on the disk:", error instanceof Error ? error.name : "error");
    }
  },
};
