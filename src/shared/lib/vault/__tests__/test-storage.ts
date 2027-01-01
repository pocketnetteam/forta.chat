import { vi } from "vitest";
import { hmacSha256, randomBytes } from "../crypto";
import { DeviceKeyLostError, type DeviceKey } from "../device-key";
import { VaultDisk, vaultDisk } from "../vault-disk";
import { afterChange, type Journal, type JournalChange, type JournalContent } from "../vault-journal";
import type { PlainStorage } from "../vault-keys";

type Content = JournalContent & { snapshot: Map<string, string> | null };

const copyOf = (content: Content | null): Content | null => content && {
  state: content.state && { ...content.state },
  entries: new Map(content.entries),
  snapshot: content.snapshot && new Map(content.snapshot),
};

/** In memory. That it does what the real ones do is checked in vault-journal.test.ts. */
export class TestJournal implements Journal {
  constructor(
    public content: Content | null = null,
    private readonly onWrite: (write: () => void) => void = (write) => write(),
    /** Like the files of the apps. Otherwise like the database of a browser. */
    readonly keepsPlain = false,
  ) {}

  async exists(): Promise<boolean> { return this.content !== null; }

  private copy(): Content { return copyOf(this.content) ?? { state: null, entries: new Map(), snapshot: null }; }

  async read(): Promise<JournalContent> {
    const { state, entries } = this.copy();
    return { state, entries };
  }

  async readSnapshot(): Promise<Map<string, string> | null> { return this.copy().snapshot; }

  async write(change: JournalChange): Promise<void> {
    const before = this.copy();
    const snapshot = change.snapshot === undefined ? before.snapshot : change.snapshot && new Map(change.snapshot);
    this.onWrite(() => { this.content = { ...afterChange(before, change), snapshot }; });
  }

  async drop(): Promise<void> {
    this.onWrite(() => { this.content = null; });
  }
}

/** The Web Locks of a browser, which Node does not have: one at a time, for all
 *  tabs. As in a browser, a lock taken inside itself waits for ever. */
export function stubLocks(): void {
  let last: Promise<unknown> = Promise.resolve();
  const request = <T>(_name: string, task: () => Promise<T>): Promise<T> => {
    const result = last.then(task);
    last = result.catch(() => undefined);
    return result;
  };
  vi.stubGlobal("navigator", { locks: { request } });
}

/** The page's own vault storage, with a journal in memory: nothing is in it, as
 *  after a fresh installation, or `journal`, as after a restart. */
export function resetVaultDisk<T extends Journal = TestJournal>(journal: T = new TestJournal() as Journal as T): T {
  Object.assign(vaultDisk, { journal, isGivenUp: false, savedSnapshot: "" });
  return journal;
}

/** What the disk holds after one write. */
interface Moment {
  local: Map<string, string>;
  journal: Content | null;
}

/**
 * localStorage and the journal of the vault, in memory. They remember every
 * state they were in: the app can be killed after any write, and localStorage,
 * which reaches the disk late, can be as old as the test wants it.
 */
export class TestStorage implements PlainStorage {
  readonly map: Map<string, string>;
  readonly journal: TestJournal;
  readonly disk: VaultDisk;
  readonly moments: Moment[] = [];
  /** Tried ones, also those that failed. */
  writes = 0;
  /** This write, and only this one, finds the disk full. */
  fullAt = -1;
  /** From this write on, everything does. */
  fullFrom = Infinity;

  /** `journal`: what it holds, or the one of another tab. `isApp`: it is a file, as on
   *  Android and in the desktop app. */
  constructor(entries: Iterable<[string, string]> = [], journal: Content | TestJournal | null = null, isApp = false) {
    this.map = new Map(entries);
    this.journal = journal instanceof TestJournal
      ? journal
      : new TestJournal(copyOf(journal), (write) => this.write(write), isApp);
    this.disk = new VaultDisk(this, this.journal);
    this.remember();
  }

  get length(): number { return this.map.size; }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.write(() => this.map.set(key, value)); }
  // Taking away always works: then the next one finds the disk full.
  removeItem(key: string): void {
    if (!this.map.delete(key)) return;
    this.writes++;
    if (this.writes === this.fullAt) this.fullAt++;
    this.remember();
  }

  private write(change: () => void): void {
    this.writes++;
    if (this.writes === this.fullAt || this.writes >= this.fullFrom) throw new DOMException("full", "QuotaExceededError");
    change();
    this.remember();
  }

  private remember(): void {
    this.moments.push({ local: new Map(this.map), journal: copyOf(this.journal.content) });
  }

  /** The last state, so far. */
  get now(): number { return this.moments.length - 1; }

  /** The storage as the next start finds it: killed at the moment `at`, and
   *  localStorage as it was at the moment `written`. */
  killed(at = this.now, written = at): TestStorage {
    return new TestStorage(this.moments[written].local, this.moments[at].journal, this.journal.keepsPlain);
  }

  /** The same, after what the start does before anything reads the vault. */
  async nextStart(at?: number, written?: number): Promise<TestStorage> {
    const next = this.killed(at, written);
    await next.disk.recover();
    return next;
  }

  /** Another tab of the browser. It has the same journal, but its localStorage
   *  does not see yet what is written here from now on. */
  otherTab(): TestStorage { return new TestStorage(this.map, this.journal); }

  /** A browser throws a damaged database away, or it is again as it was at the moment `then`. */
  loseJournal(then = -1): void {
    this.journal.content = then < 0 ? null : copyOf(this.moments[then].journal);
    this.remember();
  }

  /** Everything readable, wherever it is. */
  dump(): string {
    const { state = null, entries = new Map<string, string>(), snapshot = null } = this.journal.content ?? {};
    return [...this.map, ...entries, ...(snapshot ?? []), ["state", JSON.stringify(state)]]
      .map(([k, v]) => `${k}=${v}`).join("\n");
  }
}

/** A Keystore in memory. */
export class TestDeviceKey implements DeviceKey {
  readonly binding = "android-keystore" as const;
  readonly keys = new Map<string, { key: Uint8Array<ArrayBuffer>; at: number }>();
  /** Does not answer, as a Keystore after a bad update. */
  isBroken = false;
  private made = 0;

  async create(): Promise<{ id: string; rounds: number }> {
    const id = `key${++this.made}`;
    this.keys.set(id, { key: randomBytes(32), at: Date.now() });
    return { id, rounds: 3 };
  }

  async derive(id: string, challenge: Uint8Array<ArrayBuffer>, rounds: number): Promise<Uint8Array<ArrayBuffer>> {
    if (this.isBroken) throw new Error("KEYSTORE");
    const found = this.keys.get(id);
    if (!found) throw new DeviceKeyLostError();
    let value = challenge;
    for (let i = 0; i < rounds; i++) value = await hmacSha256(found.key, value);
    return value;
  }

  /** The rule of Keystore.kt. */
  async keepOnly(id: string | null): Promise<void> {
    for (const [other, { at }] of this.keys) {
      if (id === null || (other !== id && Date.now() - at > 24 * 60 * 60_000)) this.keys.delete(other);
    }
  }
}

/** Fast enough for tests; the floor for real vaults is checked on its own. */
export const TEST_ITERATIONS = 10;

export const MAIN_PIN = "314159";
export const SEPARATE_PIN = "271828";

/** An address and a key nobody has: only their shape matters here. */
export const testAccount = (n: number) => ({
  address: `PTestAddress${n}xxxxxxxxxxxxxxxxxxxx`,
  privateKey: String(n).repeat(64).slice(0, 64),
});
