/**
 * Moving the secrets into the vault when a PIN is set, and back when it is
 * removed. Either way the new copy is written and compared first, one single
 * step then decides which copy counts, and only after it the old copy goes.
 *
 *   PIN on:   **vault with its records** → plain copies removed
 *   PIN off:  plain copies → **the vault is given up**
 *
 * Whenever the app is killed, one whole copy is on the disk and is found again:
 * both go to a journal first, which says when they are there. Only in a browser
 * it may not hold plain copies; there the vault counts until localStorage has them
 * ({@link VaultDisk}).
 */
import { KEY_BYTES, calibrateIterations, importAesKey, randomBytes } from "./crypto";
import type { DeviceKey } from "./device-key";
import { pinInputOf } from "./pin-policy";
import {
  LEGACY_AUTH_KEY,
  PLAIN_ACTIVE_KEY,
  PLAIN_SESSIONS_KEY,
  isPlainSecret,
  isSecretKey,
  secretOwner,
} from "./secret-storage";
import { Vault } from "./vault";
import type { VaultDisk, VaultStorage } from "./vault-disk";
import {
  deriveSlotKey,
  emptyRing,
  encodeTicket,
  importStoredKey,
  newKdf,
  newRingAccount,
  sealRecord,
  sealRing,
  sealSlot,
  unusedSlot,
  type RingKeys,
} from "./vault-format";
import { VAULT_DATA_PREFIX, VAULT_KEY } from "./vault-keys";

/** Without a PIN this one lives in sessionStorage and goes with the session: the
 *  recovery phrase must never land in localStorage. */
const NEVER_PLAIN = "forta-chat:registration:mnemonic";
/** One entry in the vault for what a plain session holds besides the key. */
export const SESSION_VALUE = "session";

export interface PlainAccount {
  address: string;
  privateKey: string;
  addedAt: number;
  values: Map<string, string>;
}

/** Everything secret there is, wherever it is stored now. */
export interface Secrets {
  accounts: PlainAccount[];
  active: string | null;
  /** Belongs to no single account. */
  loose: Map<string, string>;
}

/** The vault that was just made does not open to what went in. Nothing has
 *  been changed; the PIN is simply not set. */
export class VaultCheckError extends Error {
  constructor() {
    super("The new vault did not pass its check");
    this.name = "VaultCheckError";
  }
}

function parseJson<T>(raw: string | null): T | null {
  try {
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Read the plain secrets. `roomOwner` names the account of a draft's room when
 *  it is known; a draft nobody claims is kept without an account. */
export function readPlainSecrets(
  disk: Pick<VaultStorage, "getItem" | "keys">,
  roomOwner: (draftKey: string, active: string | null) => string | null = (_key, active) => active,
): Secrets {
  const legacy = parseJson<Record<string, unknown>>(disk.getItem(LEGACY_AUTH_KEY));
  const listed = parseJson<Array<Record<string, unknown>>>(disk.getItem(PLAIN_SESSIONS_KEY)) ?? [];
  const sessions = legacy && !listed.some((s) => s?.address === legacy.address) ? [...listed, legacy] : listed;
  const accounts = sessions
    .filter((s) => typeof s?.address === "string" && typeof s.privateKey === "string" && s.privateKey !== "")
    .map((s): PlainAccount => {
      const { address, privateKey, addedAt, ...rest } = s;
      return {
        address: address as string,
        privateKey: privateKey as string,
        addedAt: typeof addedAt === "number" ? addedAt : 0,
        values: new Map(Object.keys(rest).length > 0 ? [[SESSION_VALUE, JSON.stringify(rest)]] : []),
      };
    });
  const byAddress = new Map(accounts.map((a) => [a.address, a]));
  const wantedActive = parseJson<string>(disk.getItem(PLAIN_ACTIVE_KEY));
  const active = wantedActive && byAddress.has(wantedActive) ? wantedActive : accounts[0]?.address ?? null;
  const loose = new Map<string, string>();
  for (const key of disk.keys("")) {
    if (!isSecretKey(key)) continue;
    const value = disk.getItem(key);
    if (value === null) continue;
    const openAccount = active && key.includes(":draft:") ? roomOwner(key, active) : active;
    const owner = secretOwner(key, openAccount);
    const account = owner === null ? undefined : byAddress.get(owner);
    if (account) account.values.set(key, value);
    // A profile or token of an account that is gone is of no use to anybody.
    else if (secretOwner(key, null) === null) loose.set(key, value);
  }
  return { accounts, active, loose };
}

/** Everything the open vault holds, for removing the PIN. */
export function readVaultSecrets(vault: Vault): Secrets {
  return {
    active: vault.active(),
    loose: new Map(vault.keys(null, "").filter(isSecretKey).map((key) => [key, vault.get(null, key)!])),
    accounts: vault.accounts().map(({ address, privateKey, addedAt }) => ({
      address,
      privateKey,
      addedAt,
      values: new Map(vault.keys(address, "").map((key) => [key, vault.get(address, key)!])),
    })),
  };
}

const sameValues = (a: Map<string, string>, b: Map<string, string>): boolean =>
  a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);

/** Nothing that is in `wanted` is missing or different in `found`. */
export function holdsSecrets(found: Secrets, wanted: Secrets): boolean {
  return found.accounts.length === wanted.accounts.length
    && found.active === wanted.active
    && sameValues(found.loose, wanted.loose)
    && wanted.accounts.every((account) => {
      const twin = found.accounts.find((a) => a.address === account.address);
      return !!twin && twin.privateKey === account.privateKey && sameValues(twin.values, account.values);
    });
}

function memoryStorage(entries: ReadonlyMap<string, string>): VaultStorage {
  const map = new Map(entries);
  return {
    getItem: (key) => map.get(key) ?? null,
    keys: (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix)),
    catchUp: async () => undefined,
    commit: async (changes) => {
      for (const [key, value] of changes) if (value === null) map.delete(key); else map.set(key, value);
    },
  };
}

interface NewVault {
  /** The vault and its records, as they are stored. */
  entries: Map<string, string>;
  /** Opens the vault without running the PIN again. */
  ticket: string;
}

async function buildVault(secrets: Secrets, pin: string, device: DeviceKey, iterations: number): Promise<NewVault> {
  const kdf = await newKdf(iterations, device);
  const slotKey = await deriveSlotKey(pin, kdf, device);
  const keys: RingKeys = { scope: "main", main: randomBytes(KEY_BYTES), account: randomBytes(KEY_BYTES) };
  const ring = emptyRing();
  ring.active = secrets.active;
  ring.extra = Object.fromEntries(secrets.loose);
  const entries = new Map<string, string>();
  for (const { address, privateKey, addedAt, values } of secrets.accounts) {
    const entry = await newRingAccount(address, privateKey, addedAt);
    ring.accounts.push(entry);
    const stored = { id: entry.id, dataKey: await importStoredKey(entry.dataKey) };
    entries.set(VAULT_DATA_PREFIX + entry.id, await sealRecord(stored, values));
  }
  const own = await sealSlot(slotKey, keys);
  const other = unusedSlot();
  // Which place is used says nothing: it is drawn.
  const slots: [string, string] = randomBytes(1)[0] % 2 === 0 ? [own, other] : [other, own];
  entries.set(VAULT_KEY, JSON.stringify({
    v: 1,
    kdf,
    pin: pinInputOf(pin),
    slots,
    rings: [
      await sealRing(await importAesKey(keys.main!), 0, ring),
      await sealRing(await importAesKey(keys.account), 1, emptyRing()),
    ],
  }));
  return { entries, ticket: encodeTicket(keys) };
}

export interface PinSetup {
  pin: string;
  disk: VaultDisk;
  /** With a fallback: a device whose hardware key fails its check gets none. */
  devices: DeviceKey[];
  roomOwner?: (draftKey: string, active: string | null) => string | null;
  iterations?: number;
}

/**
 * Set the first PIN: make the vault, open it from scratch with the PIN as the
 * next start will, compare, write, open. `onOpen` runs while the plain copies
 * are still there, so that nothing written from then on goes to them. Throws,
 * with everything as before, when the vault cannot be made, checked or written.
 */
export async function createVault(
  { pin, disk, devices, roomOwner, iterations }: PinSetup,
  onOpen: (vault: Vault) => void,
): Promise<Vault> {
  const madeAt = Date.now();
  const secrets = readPlainSecrets(disk, roomOwner);
  const { made, device } = await makeChecked(secrets, pin, devices, iterations ?? (await calibrateIterations()));
  const takeBack = await disk.create(made.entries, madeAt); // from here on the vault counts
  const vault = new Vault(disk, () => device);
  if (!(await vault.adopt(made.ticket)).ok) {
    await takeBack();
    throw new VaultCheckError();
  }
  onOpen(vault);
  await absorbLeftovers(vault, disk);
  return vault;
}

async function makeChecked(secrets: Secrets, pin: string, devices: DeviceKey[], iterations: number) {
  let failure: unknown = new VaultCheckError();
  for (const device of devices) {
    try {
      const made = await buildVault(secrets, pin, device, iterations);
      const probe = new Vault(memoryStorage(made.entries), () => device);
      const opened = await probe.unlock(pin);
      if (opened.ok && holdsSecrets(readVaultSecrets(probe), secrets)) return { made, device };
      failure = new VaultCheckError();
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** Remove the PIN: everything back to plain storage. The main PIN has just been
 *  entered. Throws, with the vault untouched, when it cannot. */
export function dissolveVault(vault: Vault, disk: VaultDisk, onGone: () => void): Promise<void> {
  return vault.settled(async () => {
    const secrets = readVaultSecrets(vault);
    if (vault.scope !== "main" || secrets.accounts.some((a) => !a.privateKey)) throw new VaultCheckError();
    await disk.retire(plainEntries(secrets));
    onGone();
  });
}

/** The last account has signed out, and the vault goes with it. False: it stays,
 *  because another tab has added an account that this page does not show. */
export function discardVault(vault: Vault, disk: VaultDisk, onGone: () => void): Promise<boolean> {
  return vault.settled(async () => {
    if (vault.scope !== "main" || vault.accounts().length > 0) return false;
    await disk.clear();
    onGone();
    return true;
  });
}

/** The localStorage entries an app without a PIN reads. Two accounts can have a
 *  draft for the same room; there the open account's stays. */
function plainEntries({ accounts, active, loose }: Secrets): Map<string, string> {
  const entries = new Map(loose);
  entries.delete(NEVER_PLAIN);
  const openLast = [...accounts].sort((a, b) => Number(a.address === active) - Number(b.address === active));
  for (const { values } of openLast) {
    for (const [key, value] of values) if (key !== SESSION_VALUE) entries.set(key, value);
  }
  entries.set(PLAIN_SESSIONS_KEY, JSON.stringify(accounts.map(({ address, privateKey, addedAt, values }) => ({
    address,
    privateKey,
    addedAt,
    ...(parseJson<Record<string, unknown>>(values.get(SESSION_VALUE) ?? null) ?? {}),
  }))));
  if (active) entries.set(PLAIN_ACTIVE_KEY, JSON.stringify(active));
  return entries;
}

/**
 * After the main PIN has opened the vault: plain copies that are still there
 * (the PIN has just been set, or an older version of the app ran in between) go
 * into the vault if it does not have them, and only then are they removed.
 * Resolves to the number of accounts it added.
 */
export async function absorbLeftovers(vault: Vault, disk: VaultDisk): Promise<number> {
  // The separate PIN cannot tell whether the vault already has them.
  if (vault.scope !== "main" || !disk.keys("").some(isPlainSecret)) return 0;
  // Whose room a draft is for is not known here: it is kept without an account.
  const left = readPlainSecrets(disk, () => null);
  const known = new Set(vault.accounts().map((a) => a.address));
  let added = 0;
  for (const { address, privateKey, addedAt, values } of left.accounts) {
    if (!known.has(address)) {
      vault.addAccount(address, privateKey, addedAt);
      added++;
    }
    for (const [key, value] of values) if (vault.get(address, key) === null) vault.set(address, key, value);
  }
  const isThere = (key: string): boolean => [null, ...known].some((owner) => vault.get(owner, key) !== null);
  for (const [key, value] of left.loose) if (!isThere(key)) vault.set(null, key, value);
  await vault.flush();
  await disk.removePlain();
  return added;
}
