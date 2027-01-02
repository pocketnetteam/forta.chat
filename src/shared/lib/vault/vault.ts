/**
 * The vault while the app runs: which accounts the entered PIN opened, their
 * keys, and the encrypted records behind them.
 *
 * Reads are synchronous, from memory, because the code that used to read
 * localStorage expects that. Writes change memory at once and reach the disk
 * through one queue ({@link WriteQueue}), encrypted, each as one commit.
 *
 * States: `locked` knows nothing. `open` holds everything the PIN opens.
 * `veiled` is the lock over a running app: private keys and the keys of the
 * rings are gone, only the records needed to stay connected (tokens, drafts)
 * remain.
 */
import { importAesKey } from "./crypto";
import { DeviceKeyLostError, type DeviceKey } from "./device-key";
import { VaultChangedError, type VaultStorage } from "./vault-disk";
import {
  decodeTicket,
  deriveSlotKey,
  encodeTicket,
  importStoredKey,
  newRingAccount,
  openPrivateKey,
  openRecord,
  openRing,
  openSlots,
  parseVaultFile,
  sealRecord,
  sealRing,
  type Ring,
  type RingAccount,
  type RingIndex,
  type RingKeys,
  type StoredRecord,
  type VaultFile,
  type VaultScope,
} from "./vault-format";
import { VAULT_DATA_PREFIX, VAULT_KEY } from "./vault-keys";
import {
  hasSeparatePin,
  inputFor,
  wipeKeys,
  withChangedPin,
  withSeparatePin,
  type OpenedSlot,
} from "./vault-pins";
import { WriteQueue } from "./write-queue";

export type VaultState = "locked" | "open" | "veiled";

export type VaultFailure = "wrong-pin" | "damaged" | "device-key-lost" | "gone";
export type UnlockResult =
  /** With `ticket`: the PIN of the other scope, typed over a running app.
   *  Nothing has changed; give it to {@link Vault.adopt} after a clean start. */
  | { ok: true; scope: VaultScope; ticket?: string }
  | { ok: false; reason: VaultFailure };
export type PinChangeResult = "done" | "wrong-pin" | "pin-taken";

export interface VaultAccount {
  address: string;
  addedAt: number;
  /** Empty while the vault is veiled. */
  privateKey: string;
  /** Opened by the separate PIN as well; always false in that PIN's scope. */
  separate: boolean;
}

interface OpenAccount {
  address: string;
  addedAt: number;
  ring: RingIndex;
  privateKey: string | null;
  /** Null until the new account has reached the disk. */
  stored: StoredRecord | null;
  values: Map<string, string>;
  /** Not on disk yet. Null: removed. */
  pending: Map<string, string | null>;
}

/** What the rings on the disk say, with what this page knows besides. */
interface OpenRings {
  own: Ring;
  accounts: Map<string, OpenAccount>;
}

/** Of the main ring and of the shared one. Under the separate PIN the first is null. */
type OpenRingKeys = [CryptoKey | null, CryptoKey];

const recordKey = (id: string): string => VAULT_DATA_PREFIX + id;

export class Vault {
  private current: VaultState = "locked";
  private openScope: VaultScope | null = null;
  private byAddress = new Map<string, OpenAccount>();
  /** Signed out here, but the disk does not know it yet. */
  private readonly leaving = new Set<string>();
  private activeAddress: string | null = null;
  private extra = new Map<string, string>();
  private separatePin = false;
  private ringKeys: OpenRingKeys | null = null;
  private readonly writes: WriteQueue;

  constructor(
    private readonly storage: VaultStorage,
    private readonly device: () => DeviceKey,
  ) {
    this.writes = new WriteQueue(storage, () => this.ringKeys !== null, () => this.saveRecords());
  }

  /** Something could not be written, usually for want of space. */
  set onSaveFailed(listener: (() => void) | null) { this.writes.onFailed = listener; }

  // ── What is open ──

  get state(): VaultState { return this.current; }
  get scope(): VaultScope | null { return this.openScope; }
  /** Told in the main scope only. */
  get hasSeparatePin(): boolean { return this.openScope === "main" && this.separatePin; }

  /** Which hardware key it needs; empty: none. */
  get deviceKey(): string {
    const file = this.readFile();
    return typeof file === "string" ? "" : file.kdf.deviceKey;
  }

  accounts(): VaultAccount[] {
    return [...this.byAddress.values()]
      .sort((a, b) => a.addedAt - b.addedAt)
      .map(({ address, addedAt, privateKey, ring }) => ({
        address,
        addedAt,
        privateKey: privateKey ?? "",
        separate: this.openScope === "main" && ring === 1,
      }));
  }

  active(): string | null { return this.activeAddress; }

  /** `owner` null: the value belongs to the scope, not to an account. */
  get(owner: string | null, key: string): string | null {
    return this.valuesOf(owner)?.get(key) ?? null;
  }

  keys(owner: string | null, prefix: string): string[] {
    return [...(this.valuesOf(owner)?.keys() ?? [])].filter((key) => key.startsWith(prefix));
  }

  // ── Changing it ──

  /** False when there is no such account: the value is not kept anywhere. */
  set(owner: string | null, key: string, value: string | null): boolean {
    const values = this.valuesOf(owner);
    if (!values) return false;
    if ((values.get(key) ?? null) === value) return true;
    if (value === null) values.delete(key);
    else values.set(key, value);
    if (owner === null) {
      this.changeRing(this.ownRing(), (ring) => {
        if (value === null) delete ring.extra[key];
        else ring.extra[key] = value;
      });
    } else {
      this.byAddress.get(owner)!.pending.set(key, value);
      this.writes.saveSoon();
    }
    return true;
  }

  addAccount(address: string, privateKey: string, addedAt: number): void {
    const ring = this.ownRing();
    const account: OpenAccount = {
      address, addedAt, ring, privateKey, stored: null, values: new Map(), pending: new Map(),
    };
    this.byAddress.set(address, account);
    this.activeAddress ??= address;
    this.writes.add(async () => {
      if (this.byAddress.get(address) !== account) return;
      const entry = await newRingAccount(address, privateKey, addedAt);
      const stored = { id: entry.id, dataKey: await importStoredKey(entry.dataKey) };
      const values = new Map(account.pending);
      const record = await sealRecord(stored, withChanges(new Map(), values));
      await this.updateRing(ring, (r) => {
        r.accounts.push(entry);
        return new Map([[recordKey(entry.id), record]]);
      });
      account.stored = stored;
      settlePending(account, values);
      if (this.current === "veiled") account.privateKey = null;
    });
  }

  removeAccount(address: string): void {
    const account = this.byAddress.get(address);
    if (!account) return;
    this.byAddress.delete(address);
    this.leaving.add(address);
    if (this.activeAddress === address) this.activeAddress = this.accounts()[0]?.address ?? null;
    const nextActive = this.activeAddress;
    this.writes.add(async () => {
      await this.updateRing(account.ring, (ring) => {
        const gone = ring.accounts.filter((a) => a.address === address);
        ring.accounts = ring.accounts.filter((a) => a.address !== address);
        if (ring.active === address) ring.active = ring.accounts[0]?.address ?? null;
        return new Map(gone.map((a) => [recordKey(a.id), null]));
      });
      this.leaving.delete(address);
      await this.updateRing(this.ownRing(), (ring) => { ring.active = nextActive; });
    });
  }

  setActive(address: string): void {
    if (this.activeAddress === address || !this.byAddress.has(address)) return;
    this.activeAddress = address;
    this.changeRing(this.ownRing(), (ring) => { ring.active = address; });
  }

  /** Resolves when everything changed so far is on disk; rejects when it is not. */
  flush(): Promise<void> { return this.writes.flush(); }

  /** Another tab has written: take over its accounts and what it changed in them. */
  refresh(): Promise<void> {
    return this.writes.run(() => this.follow());
  }

  /** Run `task` once this page has saved everything and knows what the other tabs
   *  have. Nobody else writes before it is over. */
  settled<T>(task: () => Promise<T>): Promise<T> {
    return this.writes.settled(async () => {
      await this.follow();
      return task();
    });
  }

  /** False when another tab has changed a PIN or removed the vault: the keys in
   *  this page are of no use any more. Under the lock there are none. */
  async isUpToDate(): Promise<boolean> {
    const file = this.readFile();
    if (typeof file === "string") return false;
    if (!this.ringKeys) return true;
    const [mainKey, sharedKey] = this.ringKeys;
    return !!(await openRing(sharedKey, 1, file.rings[1])) && (!mainKey || !!(await openRing(mainKey, 0, file.rings[0])));
  }

  // ── Opening and closing ──

  async unlock(pin: string): Promise<UnlockResult> {
    const file = this.readFile();
    if (typeof file === "string") return { ok: false, reason: file };
    let opened;
    try {
      opened = await openSlots(file, await deriveSlotKey(pin, file.kdf, this.device()));
    } catch (error) {
      if (error instanceof DeviceKeyLostError) return { ok: false, reason: "device-key-lost" };
      throw error;
    }
    if (!opened) return { ok: false, reason: "wrong-pin" };
    if (this.openScope && this.openScope !== opened.keys.scope) {
      const ticket = encodeTicket(opened.keys);
      wipeKeys(opened.keys);
      return { ok: true, scope: opened.keys.scope, ticket };
    }
    const result = await this.openWith(opened.keys);
    if (result.ok && result.scope === "main") void this.writes.run(() => this.settleInput(pin));
    return result;
  }

  /** Open with the ticket of an earlier {@link unlock}, after a clean start. */
  async adopt(ticket: string): Promise<UnlockResult> {
    const keys = decodeTicket(ticket);
    return keys ? this.openWith(keys) : { ok: false, reason: "damaged" };
  }

  /** Lock over a running app: forget the private keys, keep the connection. */
  veil(): void {
    if (this.current !== "open") return;
    this.current = "veiled";
    this.forgetPrivateKeys();
    // What was changed before the lock is still being written: an account added
    // a moment ago would be lost without the keys of the rings.
    this.writes.afterwards(() => {
      if (this.current === "veiled") this.ringKeys = null;
    });
  }

  /** Forget everything. Unsaved changes must be flushed first. */
  lock(): void {
    this.writes.clear();
    this.current = "locked";
    this.openScope = null;
    this.byAddress.clear();
    this.leaving.clear();
    this.activeAddress = null;
    this.extra.clear();
    this.separatePin = false;
    this.ringKeys = null;
  }

  // ── PINs ──

  /** Whether `pin` is the PIN this scope was opened with. The PIN of the other
   *  scope is as wrong as any other: it must not be recognized here. */
  async checkPin(pin: string): Promise<boolean> {
    const own = await this.openOwnSlot(pin);
    if (own) wipeKeys(own.keys);
    return !!own;
  }

  changePin(currentPin: string, nextPin: string): Promise<PinChangeResult> {
    return this.rewrite(currentPin, (own) => withChangedPin(own, nextPin, this.device()));
  }

  /** Main scope: give `address` a PIN of its own, or move the separate PIN to it. */
  setSeparatePin(mainPin: string, address: string, pin: string): Promise<PinChangeResult> {
    return this.rewriteSeparate(mainPin, { address, pin });
  }

  removeSeparatePin(mainPin: string): Promise<PinChangeResult> {
    return this.rewriteSeparate(mainPin, null);
  }

  // ── Internals ──

  private ownRing(): RingIndex { return this.openScope === "account" ? 1 : 0; }

  private valuesOf(owner: string | null): Map<string, string> | undefined {
    return owner === null ? this.extra : this.byAddress.get(owner)?.values;
  }

  private readFile(): VaultFile | "gone" | "damaged" {
    const raw = this.storage.getItem(VAULT_KEY);
    return raw ? parseVaultFile(raw) ?? "damaged" : "gone";
  }

  private writeFile(file: VaultFile, records: Iterable<[string, string | null]> = []): Promise<void> {
    return this.storage.commit(new Map([...records, [VAULT_KEY, JSON.stringify(file)]]));
  }

  private async rewriteSeparate(
    mainPin: string,
    separate: { address: string; pin: string } | null,
  ): Promise<PinChangeResult> {
    if (this.openScope !== "main") return "wrong-pin";
    return this.rewrite(mainPin, (own) => withSeparatePin(own, mainPin, separate, this.device()));
  }

  private async rewrite(
    pin: string,
    change: (own: OpenedSlot) => Promise<{ file: VaultFile; keys: RingKeys } | null>,
  ): Promise<PinChangeResult> {
    return this.writes.exclusive(async () => {
      const own = await this.openOwnSlot(pin);
      if (!own) return "wrong-pin";
      const next = await change(own);
      if (!next) { wipeKeys(own.keys); return "pin-taken"; }
      await this.writeFile(next.file);
      const opened = await this.load(next.keys, { isRewrite: true });
      wipeKeys(next.keys);
      if (!opened.ok) throw new VaultChangedError();
      return "done";
    });
  }

  private async openOwnSlot(pin: string): Promise<OpenedSlot | null> {
    const file = this.readFile();
    if (typeof file === "string") return null;
    const opened = await openSlots(file, await deriveSlotKey(pin, file.kdf, this.device()));
    if (!opened) return null;
    if (opened.keys.scope !== this.openScope) { wipeKeys(opened.keys); return null; }
    return { file, ...opened };
  }

  private async openWith(keys: RingKeys): Promise<UnlockResult> {
    const result = await this.writes.exclusive(() => this.load(keys), { isReading: true });
    wipeKeys(keys);
    if (!result.ok) return result;
    void this.writes.run(() => this.writes.saveAll());
    if (this.openScope === "main") void this.writes.run(() => this.tidy());
    return result;
  }

  /** Read the rings into memory. Accounts that were open keep their values. */
  private async load(keys: RingKeys, { isRewrite = false } = {}): Promise<UnlockResult> {
    const file = this.readFile();
    if (typeof file === "string") return { ok: false, reason: file };
    const ringKeys: OpenRingKeys = [
      keys.main ? await importAesKey(keys.main) : null,
      await importAesKey(keys.account),
    ];
    const rings = await this.readRings(file, ringKeys);
    if (!rings) return { ok: false, reason: "damaged" };
    this.extra = new Map(Object.entries(rings.own.extra));
    this.ringKeys = ringKeys;
    this.openScope = keys.scope;
    // Locked while a PIN was being changed: that must not open it again.
    const isLockedMeanwhile = isRewrite && this.current === "veiled";
    this.current = "open";
    this.takeOver(rings);
    if (isLockedMeanwhile) this.veil();
    return { ok: true, scope: keys.scope };
  }

  /** Like {@link load}, with the keys that are here already. Under the lock there
   *  are none: then the next PIN brings the accounts, and this only the records. */
  private async follow(): Promise<void> {
    const file = this.readFile();
    const rings = this.ringKeys && typeof file !== "string" ? await this.readRings(file, this.ringKeys) : null;
    if (rings) this.takeOver(rings);
    for (const account of this.byAddress.values()) {
      const values = account.stored && (await this.readRecord(account.stored));
      if (values) account.values = withChanges(values, account.pending);
    }
  }

  private takeOver({ own, accounts }: OpenRings): void {
    for (const address of this.leaving) accounts.delete(address);
    // Added in this page a moment ago, and not on the disk yet.
    for (const [address, account] of this.byAddress) {
      if (!account.stored && !accounts.has(address)) accounts.set(address, account);
    }
    this.byAddress = accounts;
    this.separatePin = this.openScope === "main" && hasSeparatePin(own);
    // Another tab can show another account. This page goes on with the one it has.
    const active = [this.activeAddress, own.active].find((address) => address && accounts.has(address));
    this.activeAddress = active ?? this.accounts()[0]?.address ?? null;
    if (this.current === "veiled") this.forgetPrivateKeys();
  }

  private forgetPrivateKeys(): void {
    for (const account of this.byAddress.values()) {
      // One whose first write is still under way loses its key right after it.
      if (account.stored) account.privateKey = null;
    }
  }

  /** Null: these are not the keys for it. */
  private async readRings(file: VaultFile, [mainKey, sharedKey]: OpenRingKeys): Promise<OpenRings | null> {
    const shared = await openRing(sharedKey, 1, file.rings[1]);
    const own = mainKey ? await openRing(mainKey, 0, file.rings[0]) : shared;
    if (!shared || !own) return null;

    const opened = new Map<string, OpenAccount>();
    const entries: Array<[RingAccount, RingIndex]> = shared.accounts.map((a) => [a, 1]);
    // The own ring first: an account in both was added again under its own PIN,
    // and that newer record wins.
    if (own !== shared) entries.unshift(...own.accounts.map((a): [RingAccount, RingIndex] => [a, 0]));
    for (const [entry, ring] of entries) {
      const account = await this.openAccount(entry, ring);
      if (!account) return null;
      for (const [key, value] of opened.get(entry.address)?.values ?? []) {
        if (account.values.has(key)) continue;
        account.values.set(key, value);
        account.pending.set(key, value);
      }
      opened.set(entry.address, account);
    }
    return { own, accounts: opened };
  }

  private async openAccount(entry: RingAccount, ring: RingIndex): Promise<OpenAccount | null> {
    const privateKey = await openPrivateKey(entry);
    if (!privateKey) return null;
    const { address, addedAt } = entry;
    const before = this.byAddress.get(address);
    if (before?.stored?.id === entry.id) return { ...before, ring, privateKey };
    const stored = { id: entry.id, dataKey: await importStoredKey(entry.dataKey) };
    // A damaged record costs tokens and drafts, never the account.
    const values = (await this.readRecord(stored)) ?? new Map<string, string>();
    return { address, addedAt, ring, privateKey, stored, values, pending: new Map() };
  }

  /** Main scope: remove what no longer belongs to anything. An account that is
   *  in both rings stays in the shared one; records without an account go. The
   *  rings are read from disk: another tab may have just added an account. */
  private async tidy(): Promise<void> {
    const file = this.readFile();
    const [mainKey, sharedKey] = this.ringKeys ?? [null, null];
    if (typeof file === "string" || !mainKey || !sharedKey) return;
    const own = await openRing(mainKey, 0, file.rings[0]);
    const shared = await openRing(sharedKey, 1, file.rings[1]);
    if (!own || !shared) return;
    const inShared = new Set(shared.accounts.map((a) => a.address));
    const kept = own.accounts.filter((a) => !inShared.has(a.address));
    const known = new Set([...kept, ...shared.accounts].map((a) => recordKey(a.id)));
    const stray = this.storage.keys(VAULT_DATA_PREFIX).filter((key) => !known.has(key));
    if (kept.length === own.accounts.length && stray.length === 0) return;
    file.rings[0] = await sealRing(mainKey, 0, { ...own, accounts: kept });
    await this.writeFile(file, stray.map((key) => [key, null]));
  }

  /** The other scope may have changed its PIN to a longer or shorter one. */
  private async settleInput(mainPin: string): Promise<void> {
    const file = this.readFile();
    if (typeof file === "string" || !this.ringKeys) return;
    const shared = await openRing(this.ringKeys[1], 1, file.rings[1]);
    if (!shared) return;
    const pin = inputFor(shared, mainPin, file.pin);
    if (pin !== file.pin) await this.writeFile({ ...file, pin });
  }

  private changeRing(index: RingIndex, change: (ring: Ring) => void): void {
    this.writes.add(() => this.updateRing(index, change));
  }

  /** Read the ring from disk, change it, write the file, together with the records
   *  that `change` returns. Another tab may have written in between, so memory is
   *  not the source. */
  private async updateRing(
    index: RingIndex,
    change: (ring: Ring) => Map<string, string | null> | void,
  ): Promise<void> {
    const file = this.readFile();
    const key = this.ringKeys?.[index];
    if (!key || typeof file === "string") throw new VaultChangedError();
    const ring = await openRing(key, index, file.rings[index]);
    if (!ring) throw new VaultChangedError();
    const records = change(ring);
    file.rings[index] = await sealRing(key, index, ring);
    await this.writeFile(file, records ?? []);
  }

  private async saveRecords(): Promise<void> {
    for (const account of [...this.byAddress.values()]) {
      if (account.pending.size > 0 && account.stored) await this.writeRecord(account.stored, account);
    }
  }

  private readRecord(stored: StoredRecord): Promise<Map<string, string> | null> {
    return openRecord(stored, this.storage.getItem(recordKey(stored.id)));
  }

  private async writeRecord(stored: StoredRecord, account: OpenAccount): Promise<void> {
    const changes = new Map(account.pending);
    const values = withChanges((await this.readRecord(stored)) ?? new Map(), changes);
    await this.storage.commit(new Map([[recordKey(stored.id), await sealRecord(stored, values)]]));
    settlePending(account, changes);
  }
}

function withChanges(values: Map<string, string>, changes: Map<string, string | null>): Map<string, string> {
  for (const [key, value] of changes) {
    if (value === null) values.delete(key);
    else values.set(key, value);
  }
  return values;
}

/** `saved` is on the disk. What was changed again meanwhile is still to be saved. */
function settlePending(account: OpenAccount, saved: Map<string, string | null>): void {
  for (const [key, value] of saved) {
    if ((account.pending.get(key) ?? null) === value) account.pending.delete(key);
  }
}
