/**
 * Changing PINs, as pure work on a vault file: each function takes the file and
 * the keys the current PIN opened, and returns the file to write in one piece.
 */
import { KEY_BYTES, importAesKey, randomBytes, wipe } from "./crypto";
import type { DeviceKey } from "./device-key";
import { pinInputOf } from "./pin-policy";
import { VaultChangedError } from "./vault-disk";
import {
  deriveSlotKey,
  emptyRing,
  openRing,
  openSlots,
  sealRing,
  sealSlot,
  unusedSlot,
  type PinInput,
  type Ring,
  type RingIndex,
  type RingKeys,
  type VaultFile,
} from "./vault-format";

export interface OpenedSlot {
  file: VaultFile;
  keys: RingKeys;
  index: 0 | 1;
}

/** The kind of the separate PIN, kept in the ring both scopes can read. */
const PIN_INPUT_EXTRA = "pin-input";
/** In the main ring: a separate PIN is set. */
const SEPARATE_PIN_EXTRA = "separate-pin";

export const wipeKeys = (keys: RingKeys): void => wipe(keys.main, keys.account);

export const hasSeparatePin = (mainRing: Ring): boolean => mainRing.extra[SEPARATE_PIN_EXTRA] === "1";

/** `digits6` only while every PIN is six digits. `mainPin` null: this scope
 *  cannot know the other PIN, so it can widen the input but not narrow it. */
export function inputFor(shared: Ring, mainPin: string | null, before: PinInput): PinInput {
  const separate = shared.extra[PIN_INPUT_EXTRA];
  if (mainPin === null) return separate === "digits6" ? before : "any";
  return pinInputOf(mainPin) === "digits6" && separate !== "any" ? "digits6" : "any";
}

async function mustOpenRing(file: VaultFile, index: RingIndex, keys: RingKeys): Promise<Ring> {
  const raw = index === 0 ? keys.main : keys.account;
  const ring = raw ? await openRing(await importAesKey(raw), index, file.rings[index]) : null;
  if (!ring) throw new VaultChangedError();
  return ring;
}

/** Null when another PIN already opens something else with `nextPin`. */
export async function withChangedPin(
  { file, keys, index }: OpenedSlot,
  nextPin: string,
  device: DeviceKey,
): Promise<{ file: VaultFile; keys: RingKeys } | null> {
  const nextKey = await deriveSlotKey(nextPin, file.kdf, device);
  const holder = await openSlots(file, nextKey);
  if (holder) {
    wipeKeys(holder.keys);
    if (holder.index !== index) return null;
  }
  const next: VaultFile = { ...file, rings: [...file.rings], slots: [...file.slots] };
  const shared = await mustOpenRing(file, 1, keys);
  let ringKeys = keys;
  if (keys.main) {
    // Whoever has an old copy and the old PIN must not open later copies.
    const ring = await mustOpenRing(file, 0, keys);
    ringKeys = { ...keys, main: randomBytes(KEY_BYTES) };
    next.rings[0] = await sealRing(await importAesKey(ringKeys.main!), 0, ring);
    wipe(keys.main);
  } else {
    // The key of this ring stays: the main PIN holds it too and is not here.
    shared.extra[PIN_INPUT_EXTRA] = pinInputOf(nextPin);
    next.rings[1] = await sealRing(await importAesKey(keys.account), 1, shared);
  }
  next.slots[index] = await sealSlot(nextKey, ringKeys);
  next.pin = inputFor(shared, keys.main ? nextPin : null, file.pin);
  return { file: next, keys: ringKeys };
}

/** Move the separate PIN to `separate.address`, or remove it (null). Null when
 *  the wanted PIN is the main PIN. */
export async function withSeparatePin(
  { file, keys, index }: OpenedSlot,
  mainPin: string,
  separate: { address: string; pin: string } | null,
  device: DeviceKey,
): Promise<{ file: VaultFile; keys: RingKeys } | null> {
  if (!keys.main) throw new VaultChangedError();
  const separateKey = separate ? await deriveSlotKey(separate.pin, file.kdf, device) : null;
  if (separateKey) {
    const holder = await openSlots(file, separateKey);
    if (holder) wipeKeys(holder.keys);
    if (holder?.index === index) return null;
  }

  const mainRing = await mustOpenRing(file, 0, keys);
  const oldShared = await mustOpenRing(file, 1, keys);
  const everyone = [...mainRing.accounts, ...oldShared.accounts];
  const chosen = separate ? everyone.filter((a) => a.address === separate.address) : [];
  if (separate && chosen.length === 0) throw new Error("No such account in the vault");

  const shared = emptyRing();
  if (separate) {
    shared.accounts = chosen;
    shared.active = separate.address;
    shared.extra = { ...oldShared.extra, [PIN_INPUT_EXTRA]: pinInputOf(separate.pin) };
    mainRing.extra[SEPARATE_PIN_EXTRA] = "1";
  } else {
    delete mainRing.extra[SEPARATE_PIN_EXTRA];
  }
  mainRing.accounts = everyone.filter((a) => !chosen.includes(a));

  // A new key for the shared ring: the PIN that opened it until now must not
  // open what is written from here on.
  const ringKeys: RingKeys = { scope: "main", main: keys.main, account: randomBytes(KEY_BYTES) };
  wipe(keys.account);
  const slots: [string, string] = [unusedSlot(), unusedSlot()];
  slots[index] = await sealSlot(await deriveSlotKey(mainPin, file.kdf, device), ringKeys);
  if (separateKey) {
    const own: RingKeys = { scope: "account", main: null, account: ringKeys.account };
    slots[index === 0 ? 1 : 0] = await sealSlot(separateKey, own);
  }
  return {
    keys: ringKeys,
    file: {
      ...file,
      pin: inputFor(shared, mainPin, file.pin),
      slots,
      rings: [
        await sealRing(await importAesKey(ringKeys.main!), 0, mainRing),
        await sealRing(await importAesKey(ringKeys.account), 1, shared),
      ],
    },
  };
}
