/**
 * What the vault looks like on disk, and the cryptography between a PIN and an
 * account's private key:
 *
 *   PIN --PBKDF2--> stretched --(device key)--> slot key
 *   slot key     opens one of two slots        -> ring keys
 *   ring key     opens a ring                  -> per account: core key, data key
 *   core key     opens the private key
 *   data key     opens the account's record of tokens, drafts, hidden chats
 *
 * The slot of the main PIN holds the keys of both rings, the slot of the
 * separate PIN only the key of its own. Both slots and both rings exist in
 * every vault and have the same size, so the file does not tell whether a
 * separate PIN was ever set. See docs/pin-lock.md.
 */
import {
  KEY_BYTES,
  SALT_BYTES,
  expandKey,
  fromBase64,
  hmacSha256,
  importAesKey,
  open,
  openJson,
  randomBytes,
  seal,
  sealJson,
  sealedSize,
  stretchPin,
  toBase64,
  wipe,
} from "./crypto";
import { DeviceKeyLostError, type DeviceBinding, type DeviceKey } from "./device-key";

/** `main` opens everything, `account` only what was added under its own PIN. */
export type VaultScope = "main" | "account";
/** Index into `rings`: 0 belongs to the main PIN alone, 1 to both. */
export type RingIndex = 0 | 1;
/** What the lock screen offers before it knows which PIN will be typed. */
export type PinInput = "digits6" | "any";

export interface VaultKdf {
  iterations: number;
  salt: string;
  device: DeviceBinding;
  /** Which hardware key; empty without one. */
  deviceKey: string;
  rounds: number;
}

export interface VaultFile {
  v: 1;
  kdf: VaultKdf;
  pin: PinInput;
  slots: [string, string];
  rings: [string, string];
}

export interface RingAccount {
  id: string;
  address: string;
  addedAt: number;
  coreKey: string;
  dataKey: string;
  /** The private key, sealed with `coreKey`. */
  core: string;
}

export interface Ring {
  accounts: RingAccount[];
  active: string | null;
  /** Settings and other secrets of this scope that belong to no account. */
  extra: Record<string, string>;
}

export interface RingKeys {
  scope: VaultScope;
  /** Null in the account scope. */
  main: Uint8Array<ArrayBuffer> | null;
  account: Uint8Array<ArrayBuffer>;
}

const ROLE_MAIN = 1;
const ROLE_ACCOUNT = 2;
const SLOT_BYTES = 1 + KEY_BYTES * 2;
const RING_PAD_BYTES = 4096;
const RECORD_PAD_BYTES = 1024;

const SLOT_CONTEXT = "forta-vault/1/slot";
const ringContext = (index: RingIndex): string => `forta-vault/1/ring/${index}`;
const coreContext = (id: string): string => `forta-vault/1/core/${id}`;
const dataContext = (id: string): string => `forta-vault/1/data/${id}`;

export const emptyRing = (): Ring => ({ accounts: [], active: null, extra: {} });

/** Same length for the used and the unused slot. */
export const unusedSlot = (): string => toBase64(randomBytes(sealedSize(SLOT_BYTES)));

export async function newKdf(iterations: number, device: DeviceKey): Promise<VaultKdf> {
  const { id, rounds } = await device.create();
  return { iterations, salt: toBase64(randomBytes(SALT_BYTES)), device: device.binding, deviceKey: id, rounds };
}

/** The key that opens a slot. One PBKDF2 run serves both slots. */
export async function deriveSlotKey(pin: string, kdf: VaultKdf, device: DeviceKey): Promise<CryptoKey> {
  if (kdf.device !== "none" && device.binding !== kdf.device) throw new DeviceKeyLostError();
  const stretched = await stretchPin(pin, fromBase64(kdf.salt), kdf.iterations);
  let secret: Uint8Array<ArrayBuffer> = stretched;
  if (kdf.device !== "none") {
    // The native side sees a value derived from the stretched PIN, not the
    // stretched PIN: knowing it and the answer is not enough to make the key.
    const challenge = await expandKey(stretched, "forta-vault/1/device");
    const factor = await device.derive(kdf.deviceKey, challenge, kdf.rounds);
    secret = await hmacSha256(stretched, factor);
    wipe(challenge, factor);
  }
  const raw = await expandKey(secret, SLOT_CONTEXT);
  const key = await importAesKey(raw);
  wipe(stretched, secret, raw);
  return key;
}

export async function sealSlot(slotKey: CryptoKey, keys: RingKeys): Promise<string> {
  const bytes = randomBytes(SLOT_BYTES);
  bytes[0] = keys.main ? ROLE_MAIN : ROLE_ACCOUNT;
  // Without the main key the random filling stays in its place.
  if (keys.main) bytes.set(keys.main, 1);
  bytes.set(keys.account, 1 + KEY_BYTES);
  const sealed = await seal(slotKey, bytes, SLOT_CONTEXT);
  wipe(bytes);
  return sealed;
}

/** Tries both slots every time, so the answer takes as long for either PIN. */
export async function openSlots(
  file: VaultFile,
  slotKey: CryptoKey,
): Promise<{ keys: RingKeys; index: 0 | 1 } | null> {
  const plain = await Promise.all(file.slots.map((slot) => open(slotKey, slot, SLOT_CONTEXT)));
  let found: { keys: RingKeys; index: 0 | 1 } | null = null;
  plain.forEach((bytes, index) => {
    if (!bytes || bytes.length !== SLOT_BYTES) return;
    const isMain = bytes[0] === ROLE_MAIN;
    if (!found) {
      found = {
        index: index as 0 | 1,
        keys: {
          scope: isMain ? "main" : "account",
          main: isMain ? bytes.slice(1, 1 + KEY_BYTES) : null,
          account: bytes.slice(1 + KEY_BYTES),
        },
      };
    }
    wipe(bytes);
  });
  return found;
}

export const sealRing = (key: CryptoKey, index: RingIndex, ring: Ring): Promise<string> =>
  sealJson(key, ring, ringContext(index), RING_PAD_BYTES);

export async function openRing(key: CryptoKey, index: RingIndex, sealed: string): Promise<Ring | null> {
  const ring = await openJson<Partial<Ring>>(key, sealed, ringContext(index));
  if (!ring || !Array.isArray(ring.accounts)) return null;
  return { accounts: ring.accounts, active: ring.active ?? null, extra: ring.extra ?? {} };
}

export async function newRingAccount(address: string, privateKey: string, addedAt: number): Promise<RingAccount> {
  const id = toBase64(randomBytes(9)).replace(/\+/g, "-").replace(/\//g, "_");
  const coreKey = randomBytes(KEY_BYTES);
  const dataKey = randomBytes(KEY_BYTES);
  const core = await sealJson(await importAesKey(coreKey), { privateKey }, coreContext(id), 256);
  const account = { id, address, addedAt, coreKey: toBase64(coreKey), dataKey: toBase64(dataKey), core };
  wipe(coreKey, dataKey);
  return account;
}

export async function openPrivateKey(account: RingAccount): Promise<string | null> {
  const raw = fromBase64(account.coreKey);
  const key = await importAesKey(raw);
  wipe(raw);
  const core = await openJson<{ privateKey?: unknown }>(key, account.core, coreContext(account.id));
  return typeof core?.privateKey === "string" ? core.privateKey : null;
}

/** An account's tokens, drafts and hidden chats. */
export interface StoredRecord {
  id: string;
  dataKey: CryptoKey;
}

export function sealRecord({ id, dataKey }: StoredRecord, values: Map<string, string>): Promise<string> {
  return sealJson(dataKey, { v: 1, values: Object.fromEntries(values) }, dataContext(id), RECORD_PAD_BYTES);
}

/** Null when there is none, or it does not open. */
export async function openRecord({ id, dataKey }: StoredRecord, sealed: string | null): Promise<Map<string, string> | null> {
  const record = sealed && (await openJson<{ values?: Record<string, string> }>(dataKey, sealed, dataContext(id)));
  return record && record.values ? new Map(Object.entries(record.values)) : null;
}

/** The keys a PIN has opened, for a page that starts anew. */
export const encodeTicket = (keys: RingKeys): string =>
  JSON.stringify([keys.main ? toBase64(keys.main) : null, toBase64(keys.account)]);

export function decodeTicket(ticket: string): RingKeys | null {
  try {
    const [main, account] = JSON.parse(ticket) as [string | null, string];
    return {
      scope: main ? "main" : "account",
      main: main ? fromBase64(main) : null,
      account: fromBase64(account),
    };
  } catch {
    return null;
  }
}

export async function importStoredKey(encoded: string): Promise<CryptoKey> {
  const raw = fromBase64(encoded);
  const key = await importAesKey(raw);
  wipe(raw);
  return key;
}

const isPair = (value: unknown): value is [string, string] =>
  Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string" && v.length > 0);

/** Null for anything this version cannot open. */
export function parseVaultFile(raw: string | null): VaultFile | null {
  if (!raw) return null;
  try {
    const file = JSON.parse(raw) as Partial<VaultFile> | null;
    const kdf = file?.kdf;
    if (file?.v !== 1 || !kdf || !isPair(file.slots) || !isPair(file.rings)) return null;
    if (!(kdf.iterations > 0) || typeof kdf.salt !== "string") return null;
    if (kdf.device !== "none" && kdf.device !== "android-keystore") return null;
    return {
      v: 1,
      kdf: {
        iterations: kdf.iterations,
        salt: kdf.salt,
        device: kdf.device,
        deviceKey: kdf.deviceKey ?? "",
        rounds: kdf.rounds ?? 0,
      },
      pin: file.pin === "digits6" ? "digits6" : "any",
      slots: file.slots,
      rings: file.rings,
    };
  } catch {
    return null;
  }
}
