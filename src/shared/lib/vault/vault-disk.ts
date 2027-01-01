/**
 * Where the vault is kept, twice: in a journal and in localStorage.
 *
 * localStorage alone will not do. It never says when a change is on the disk, up to
 * a minute passes, and a kill before that takes it back. A PIN that was just
 * confirmed would be gone at the next start, or, when it was just turned off, the
 * keys with it. The journal says when, so every change goes there first.
 * localStorage gets it right after: the app reads from there, because that answers
 * at once, and it is the copy that is left if a browser loses the journal.
 *
 * Every start brings localStorage up to the journal ({@link VaultDisk.recover}).
 * See docs/pin-lock.md.
 */
import { withTimeout } from "@/shared/lib/with-timeout";
import { DbJournal } from "./db-journal";
import { FileJournal } from "./file-journal";
import { PLAIN_SESSIONS_KEY, isPlainSecret } from "./secret-storage";
import { systemFiles } from "./vault-files";
import { vaultState, type Journal, type JournalChange, type JournalContent, type VaultState } from "./vault-journal";
import {
  RENEWAL_KEY,
  VAULT_DATA_PREFIX,
  VAULT_KEY,
  VAULT_MARK_KEY,
  VAULT_PREFIX,
  VAULT_TRIES_KEY,
  VAULT_TURN_KEY,
  storageKeys,
  type PlainStorage,
} from "./vault-keys";
import { withVaultLock } from "./web-lock";

/** Null removes. */
export type VaultChanges = ReadonlyMap<string, string | null>;

/** Whoever changes something holds the lock of the vault, from `catchUp` to `commit`. */
export interface VaultStorage {
  getItem(key: string): string | null;
  keys(prefix: string): string[];
  /** Make sure that what is read next is the latest there is. Rejects with a
   *  {@link VaultChangedError} when there is no vault any more. */
  catchUp(): Promise<void>;
  /** All of it or nothing. On the disk when it resolves. */
  commit(changes: VaultChanges): Promise<void>;
}

/** Another tab has changed a PIN or turned it off: what this page has is of no use any more. */
export class VaultChangedError extends Error {
  constructor() {
    super("The vault has changed under this page");
    this.name = "VaultChangedError";
  }
}

/** By then localStorage has long been written, or read from the disk again. */
const KEPT_MS = 24 * 60 * 60_000;
const READ_TIMEOUT_MS = 3000;
const DONE = "done:";
const WANTED = "wanted";

const VAULT_KEYS = new Set([VAULT_KEY, VAULT_TRIES_KEY, VAULT_TURN_KEY]);
const isPartOfVault = (key: string): boolean => VAULT_KEYS.has(key) || key.startsWith(VAULT_DATA_PREFIX);

const isOld = (at: number): boolean => Date.now() - at > KEPT_MS;
const newMark = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const turnOf = (value: string | null | undefined): number => Number(value ?? 0) || 0;
const without = (keys: Iterable<string>): Map<string, null> => new Map([...keys].map((key) => [key, null]));

/** There is a copy of the keys in it, or there need not be one. */
const isUsable = ({ state, entries }: JournalContent): boolean =>
  state?.kind === "none" || !!state?.plain || (!!state && entries.has(VAULT_KEY));

/** All of it, in this order, or nothing. */
function applyInOrder(storage: PlainStorage, changes: Iterable<readonly [string, string | null]>): void {
  const put = (key: string, value: string | null): void =>
    value === null ? storage.removeItem(key) : storage.setItem(key, value);
  const undo: Array<[string, string | null]> = [];
  try {
    for (const [key, value] of changes) {
      const before = storage.getItem(key);
      put(key, value);
      undo.unshift([key, before]);
    }
  } catch (error) {
    // Backwards: every step leads to something that has fitted before.
    for (const [key, before] of undo) put(key, before);
    throw error;
  }
}

/** All of it or nothing. Removing first makes room. */
const apply = (storage: PlainStorage, changes: VaultChanges): void =>
  applyInOrder(storage, [...changes].sort(([, a], [, b]) => Number(a !== null) - Number(b !== null)));

export class VaultDisk implements VaultStorage {
  /** In a browser: the PIN was turned off and the browser killed too soon. The vault
   *  counts once more, and whoever opens it with the main PIN finishes that. */
  isGivenUp = false;
  private savedSnapshot = "";

  constructor(
    private readonly local: PlainStorage,
    private readonly journal: Journal,
  ) {}

  getItem(key: string): string | null { return this.local.getItem(key); }
  keys(prefix: string): string[] { return storageKeys(this.local, prefix); }

  /** What another tab wrote a moment ago is in the journal, but this one may not
   *  see it in localStorage yet, and would undo it with its next change. */
  async catchUp(): Promise<void> {
    let content: JournalContent;
    try {
      content = await withTimeout(this.journal.read(), READ_TIMEOUT_MS, "Reading the vault");
    } catch {
      return; // Then nothing can be written either. What is open stays open.
    }
    const { state, entries } = content;
    if (this.hasVault && this.isNewerThan(entries)) return this.refillJournal(entries);
    if (state && state.kind !== "on" && !this.isGivenUp) throw new VaultChangedError();
    if (state && entries.has(VAULT_KEY)) this.follow(entries);
  }

  async commit(changes: VaultChanges): Promise<void> {
    const next = new Map([...this.nextTurn(), ...changes]);
    const before = this.valuesOf(next.keys());
    try {
      await this.write({ entries: next });
      apply(this.local, next);
    } catch (error) {
      await this.undo({ entries: before }, next);
      throw error;
    }
  }

  /**
   * A new vault, in one step, made from what was plain at the time `madeAt`. On
   * failure everything is as it was. Resolves to a way to take it back, for as
   * long as the plain copies are still there.
   */
  create(entries: ReadonlyMap<string, string>, madeAt: number): Promise<() => Promise<void>> {
    return withVaultLock(async () => {
      const before = (await this.journal.exists())
        ? { ...(await this.journal.read()), snapshot: await this.journal.readSnapshot() }
        : null;
      const whole = new Map([...this.nextTurn(before?.entries), ...entries]);
      const marked = new Map([...whole, [VAULT_MARK_KEY, newMark()]]);
      const localBefore = this.valuesOf(marked.keys());
      const takeBack = async (): Promise<void> => {
        apply(this.local, localBefore);
        if (before?.state) await this.journal.write({ ...before, state: before.state, isWhole: true });
        else await this.journal.drop();
      };
      this.savedSnapshot = "";
      try {
        const state = vaultState("on", marked.get(VAULT_MARK_KEY), madeAt);
        await this.journal.write({ entries: whole, isWhole: true, state, snapshot: null });
        const old = [...this.vaultEntries().keys()].filter((key) => !whole.has(key));
        apply(this.local, new Map([...without(old), ...marked]));
      } catch (error) {
        await takeBack().catch(() => undefined);
        throw error;
      }
      return () => withVaultLock(takeBack);
    });
  }

  /**
   * Everything plain in localStorage is in the vault now: take it out. Should a
   * kill bring it back, the next start knows by the mark that it is old. Otherwise
   * it would look new, and an account that has signed out since would return with it.
   */
  removePlain(): Promise<void> {
    return withVaultLock(async () => {
      const mark = newMark();
      await this.write({ state: vaultState("on", mark) });
      this.dropPlain();
      this.local.setItem(RENEWAL_KEY, WANTED); // the files still show it
      this.local.setItem(VAULT_MARK_KEY, mark);
    });
  }

  /**
   * The PIN goes: `plain` is what localStorage holds without one, and it counts
   * once the mark is there, which comes last. But nobody can say when that is on
   * the disk. So the journal keeps a copy of the keys: `plain` itself, for good,
   * or, where that must not be, the vault, for a day. On failure everything is as
   * it was. The caller holds the lock, see {@link VaultStorage}.
   */
  async retire(plain: ReadonlyMap<string, string>): Promise<void> {
    const state = (await this.journal.read()).state ?? vaultState("on", this.local.getItem(VAULT_MARK_KEY) ?? "");
    const vault = this.vaultEntries();
    const off = vaultState("off", newMark());
    const entries = this.nextTurn();
    try {
      await this.write(this.journal.keepsPlain
        ? { entries, isWhole: true, state: { ...off, plain: [...plain] } }
        : { entries, state: off });
      this.local.setItem(RENEWAL_KEY, WANTED); // should the next step fail, the files may show plain copies
      applyInOrder(this.local, [...plain, ...entries, ...this.withoutVault(), [VAULT_MARK_KEY, off.mark]]);
    } catch (error) {
      await this.undo({ entries: vault, isWhole: true, state }, entries);
      throw error;
    }
    this.isGivenUp = false;
    this.savedSnapshot = "";
  }

  /**
   * Without a PIN: an account was added or has signed out. The plain copies that
   * the journal has kept of a PIN that was turned off have to follow.
   */
  async followPlain(): Promise<void> {
    if (!this.journal.keepsPlain) return;
    try {
      if (!(await this.journal.exists())) return;
      await withVaultLock(async () => {
        if (!(await this.journal.read()).state?.plain) return;
        const state = { ...vaultState("off", newMark()), plain: this.plainEntries() };
        await this.journal.write({ state });
        this.local.setItem(VAULT_MARK_KEY, state.mark);
      });
    } catch (error) {
      console.warn("[vault] the copy of the accounts was not changed:", error instanceof Error ? error.name : "error");
    }
  }

  /** The last account has signed out: the vault goes for good. Under the lock as well. */
  async clear(): Promise<void> {
    const mark = newMark();
    const entries = this.nextTurn();
    await this.journal.write({ entries, isWhole: true, state: vaultState("none", mark), snapshot: null });
    applyInOrder(this.local, [...this.withoutVault(), ...entries, [VAULT_MARK_KEY, mark]]);
    this.isGivenUp = false;
    this.savedSnapshot = "";
  }

  /**
   * Before anything reads the vault: make up for what a kill has taken back from
   * localStorage. Without a PIN it costs one look whether there is a journal.
   * Resolves to true when more than the vault had to be filled in again; what the
   * page has read from localStorage before is wrong then.
   */
  recover(): Promise<boolean> {
    return withVaultLock(async () => {
      if (!this.hasVault && !(await this.journal.exists())) return false;
      const content = await this.journal.read();
      const { state, entries } = content;
      if (!state || !isUsable(content) || this.isNewerThan(entries)) {
        await this.refillJournal(entries);
        return false;
      }
      const isOff = state.kind !== "on";
      const isBehind = (state.mark !== "" && state.mark !== this.local.getItem(VAULT_MARK_KEY)) || (isOff && this.hasVault);
      if (isOff && !isBehind) {
        // A database has kept the vault of then, for as long as a kill could bring that back to localStorage.
        // The mark and the turn stay there: should a browser bring back the database, it is known to be old.
        if (isOld(state.at)) await (this.journal.keepsPlain ? this.journal.write({ snapshot: null }) : this.journal.drop());
        return false;
      }
      if (state.kind === "none" || state.plain) return this.bringPlain(state);
      this.isGivenUp = isOff;
      const snapshot = await this.journal.readSnapshot();
      const isRefilled = snapshot !== null && this.hasNewFiles;
      if (isRefilled) this.refillLocal(snapshot, state, entries);
      else this.follow(entries);
      if (isBehind && !isRefilled) this.dropOldCopies(state);
      if (snapshot) await this.forgetOldSnapshot();
      return isRefilled;
    });
  }

  private get hasVault(): boolean { return this.local.getItem(VAULT_KEY) !== null; }

  /** The system has just replaced them: there is no trace of an account. */
  private get hasNewFiles(): boolean { return !this.hasVault && !this.keys("").some(isPlainSecret); }

  /** A browser can lose the last changes of its database. Then localStorage is the
   *  newer copy, if there are keys in it. */
  private isNewerThan(entries: ReadonlyMap<string, string>): boolean {
    return turnOf(this.local.getItem(VAULT_TURN_KEY)) > turnOf(entries.get(VAULT_TURN_KEY))
      && (this.hasVault || this.local.getItem(PLAIN_SESSIONS_KEY) !== null);
  }

  /** The journal is empty or too old: localStorage has the copy that is left. */
  private refillJournal(entries: ReadonlyMap<string, string>): Promise<void> {
    const mark = this.local.getItem(VAULT_MARK_KEY) ?? "";
    if (this.hasVault) {
      return this.journal.write({ entries: this.vaultEntries(), isWhole: true, state: vaultState("on", mark) });
    }
    // The PIN was turned off. What is left of the vault stays as after any other time.
    if (entries.has(VAULT_KEY)) return this.journal.write({ entries: this.vaultEntries(), state: vaultState("off", mark) });
    return this.journal.drop();
  }

  /** The files are new and empty. The vault comes after the rest: where it is, all of that is, too. */
  private refillLocal(snapshot: VaultChanges, { kind, mark }: VaultState, entries: VaultChanges): void {
    const marks: Array<[string, string]> = kind === "on" && mark ? [[VAULT_MARK_KEY, mark]] : [];
    apply(this.local, new Map([...snapshot, ...marks, ...entries]));
  }

  /** The vault in localStorage becomes the one of the journal. */
  private follow(entries: VaultChanges): void {
    const stray = [...this.vaultEntries().keys()].filter((key) => !entries.has(key));
    const changed = [...entries].filter(([key, value]) => this.local.getItem(key) !== value);
    apply(this.local, new Map([...without(stray), ...changed]));
  }

  /** localStorage is older than the state: what is plain in it is in the vault as well. */
  private dropOldCopies({ kind, mark, at }: VaultState): void {
    this.dropOldPlain(at);
    this.local.setItem(RENEWAL_KEY, WANTED);
    if (kind === "on") this.local.setItem(VAULT_MARK_KEY, mark);
  }

  /**
   * There is no PIN, but localStorage does not know it yet: it gets the plain
   * copies, if there are any, and the rest as well if its files are new. That may
   * not reach the disk either, so it has a mark of its own. True: see `recover`. On
   * a full disk there is no mark, and the page that starts anew then finds nothing to do.
   */
  private async bringPlain({ kind, plain = [], at }: VaultState): Promise<boolean> {
    const snapshot = this.hasNewFiles ? await this.journal.readSnapshot() : null;
    const next = vaultState(kind, newMark());
    const marks = await this.journal.write({ state: { ...next, ...(plain.length > 0 && { plain }) } })
      // Without the mark localStorage counts as old for as long as it takes.
      .then((): Array<[string, string]> => [[VAULT_MARK_KEY, next.mark]], () => []);
    const before = this.plainEntries();
    const isNewer = hasAccountAfter(at, this.local.getItem(PLAIN_SESSIONS_KEY));
    const old = isNewer ? [] : before.map(([key]) => key);
    const missing = plain.filter(([key]) => !isNewer || this.local.getItem(key) === null);
    apply(this.local, new Map([...without(old), ...this.withoutVault(), ...(snapshot ?? []), ...missing, ...marks]));
    return snapshot !== null || (plain.length > 0 && JSON.stringify(before) !== JSON.stringify(this.plainEntries()));
  }

  // ── Replacing the files of localStorage (features/app-lock/model/storage-renewal.ts) ──

  /** Plain copies were removed, but their bytes are still in the files. */
  get isRenewalWanted(): boolean { return this.local.getItem(RENEWAL_KEY) === WANTED; }

  /** Write down what else is in localStorage, for new files. Again whenever it has changed. */
  saveSnapshot(): Promise<void> {
    return withVaultLock(async () => {
      const others = this.keys("").filter((key) => !key.startsWith(VAULT_PREFIX) && !isPlainSecret(key));
      const snapshot = new Map(others.map((key) => [key, this.local.getItem(key) ?? ""]));
      const text = JSON.stringify([...snapshot]);
      if (text === this.savedSnapshot) return;
      await this.write({ snapshot });
      this.savedSnapshot = text;
    });
  }

  private async forgetOldSnapshot(): Promise<void> {
    const value = this.local.getItem(RENEWAL_KEY);
    // Nothing is said of the files: they are the new ones, just filled or filled by a page that was killed.
    if (value === null) this.local.setItem(RENEWAL_KEY, DONE + Date.now());
    if (!value?.startsWith(DONE) || !isOld(Number(value.slice(DONE.length)))) return;
    await this.journal.write({ snapshot: null });
    this.local.removeItem(RENEWAL_KEY);
  }

  /** Everything is being erased, and the page has to do it. */
  async erase(): Promise<void> {
    await this.journal.drop().catch(() => undefined);
  }

  // ── Internals ──

  private write(change: JournalChange): Promise<void> {
    return this.journal.write({ known: () => this.vaultEntries(), ...change });
  }

  /** The next start must not find what the caller believes has failed: if it cannot
   *  be taken back in the journal, localStorage is made the newer copy. */
  private async undo(change: JournalChange, failed: VaultChanges): Promise<void> {
    await this.write(change).catch(() => apply(this.local, this.nextTurn(failed)));
  }

  /** Higher than any before, also of a copy that was lost or with the clock set back. It
   *  is written first: half a change is still newer than a journal from some time ago. */
  private nextTurn(others: VaultChanges = new Map()): Map<string, string> {
    const last = Math.max(turnOf(this.local.getItem(VAULT_TURN_KEY)), turnOf(others.get(VAULT_TURN_KEY)));
    return new Map([[VAULT_TURN_KEY, String(Math.max(Date.now(), last + 1))]]);
  }

  private valuesOf(keys: Iterable<string>): Map<string, string | null> {
    return new Map([...keys].map((key) => [key, this.local.getItem(key)]));
  }

  private plainEntries(): Array<readonly [string, string]> {
    return this.keys("").filter(isPlainSecret).sort().map((key) => [key, this.local.getItem(key)!]);
  }

  private dropPlain(): void {
    for (const key of this.keys("").filter(isPlainSecret)) this.local.removeItem(key);
  }

  /** What was plain at the time `at`. An account that was added later cannot be an
   *  old copy, and may be nowhere else: then all of it waits for the main PIN. */
  private dropOldPlain(at: number): void {
    if (!hasAccountAfter(at, this.local.getItem(PLAIN_SESSIONS_KEY))) this.dropPlain();
  }

  private vaultEntries(): Map<string, string> {
    return new Map(this.keys(VAULT_PREFIX).filter(isPartOfVault).map((key) => [key, this.local.getItem(key)!]));
  }

  /** The vault first: records without a vault are nothing, a vault without its records would count. */
  private withoutVault(): Map<string, null> {
    const rest = [...this.vaultEntries().keys()].filter((key) => key !== VAULT_TURN_KEY);
    return without([VAULT_KEY, ...rest, RENEWAL_KEY]);
  }
}

function hasAccountAfter(at: number, sessions: string | null): boolean {
  try {
    const list = JSON.parse(sessions ?? "[]") as Array<{ addedAt?: unknown }>;
    return list.some(({ addedAt }) => typeof addedAt === "number" && addedAt > at);
  } catch {
    return false; // of no use to anybody
  }
}

const files = systemFiles();

/** Of this page. localStorage is looked up late: a test may replace it. */
export const vaultDisk = new VaultDisk(
  {
    get length() { return localStorage.length; },
    key: (index) => localStorage.key(index),
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  },
  files ? new FileJournal(files) : new DbJournal(),
);
