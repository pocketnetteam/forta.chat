/**
 * The first copy of the vault, behind {@link VaultDisk}. It is there for what
 * localStorage cannot do: `write` resolves when the change is on the disk.
 *
 * In the apps for Android and for computers it is a file of its own
 * (file-journal.ts), in a browser a database (db-journal.ts).
 */

/**
 * localStorage gets each `mark` as well. One that does not have it is older than
 * the state (see vault-disk.ts).
 *
 * - `on`: the vault counts, and everything plain that localStorage had before the
 *   mark is in it. Without a mark that is not known.
 * - `off`: the PIN was turned off. The plain copies count once localStorage has
 *   the `mark`, which is written after them; until then it is `plain`, and where
 *   there is none, still the vault.
 * - `none`: the last account has signed out. There is nothing to keep.
 */
export interface VaultState {
  kind: "on" | "off" | "none";
  mark: string;
  at: number;
  /** With `off`, and only if {@link Journal.keepsPlain}: what localStorage holds without a PIN. */
  plain?: ReadonlyArray<readonly [string, string]>;
}

export const vaultState = (kind: VaultState["kind"], mark = "", at = Date.now()): VaultState => ({ kind, mark, at });

export interface JournalContent {
  state: VaultState | null;
  entries: Map<string, string>;
}

export interface JournalChange {
  /** Null removes an entry. */
  entries?: ReadonlyMap<string, string | null>;
  /** `entries` is all there is from now on. */
  isWhole?: boolean;
  state?: VaultState;
  snapshot?: ReadonlyMap<string, string> | null;
  /** What the vault consists of without this change. For a journal that turns out
   *  to be empty: the browser has thrown the database away as damaged, and a new
   *  one with nothing but the change would pass for a whole vault. */
  known?: () => ReadonlyMap<string, string>;
}

export interface Journal {
  /** What is deleted from it is gone, so plain keys may be in it for a while. */
  readonly keepsPlain: boolean;
  /** Asking does not make one. */
  exists(): Promise<boolean>;
  read(): Promise<JournalContent>;
  /** What localStorage held besides the vault, for the time its files are replaced. */
  readSnapshot(): Promise<Map<string, string> | null>;
  /** All of the change or nothing. On the disk, and read back, when it resolves. */
  write(change: JournalChange): Promise<void>;
  drop(): Promise<void>;
}

/** What was written is not what is there. */
export class VaultWriteError extends Error {
  constructor() {
    super("The disk did not keep a change of the vault");
    this.name = "VaultWriteError";
  }
}

/** What is in the journal after a change: the same for every kind. */
export function afterChange(
  { state: oldState, entries: old }: JournalContent,
  { entries = new Map(), isWhole = false, state, known }: JournalChange,
): JournalContent {
  const isEmpty = !!known && !oldState;
  const next = new Map<string, string>(isWhole ? [] : [...old, ...(isEmpty ? known() : [])]);
  for (const [key, value] of entries) if (value === null) next.delete(key); else next.set(key, value);
  return { state: state ?? (isEmpty ? vaultState("on") : oldState), entries: next };
}
