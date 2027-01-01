/**
 * The primitives of the PIN vault. Everything here is WebCrypto: PBKDF2-SHA256
 * to make a PIN expensive to guess, HMAC-SHA256 as the key-derivation step
 * after it (HKDF-Expand with one block), AES-256-GCM to encrypt.
 *
 * Nothing in this file logs, and no error it throws carries a PIN or a key.
 */

export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** WebCrypto is missing on plain http pages and in very old WebViews. */
export class CryptoUnavailableError extends Error {
  constructor() {
    super("WebCrypto is not available here");
    this.name = "CryptoUnavailableError";
  }
}

function subtle(): SubtleCrypto {
  const api = globalThis.crypto?.subtle;
  if (!api) throw new CryptoUnavailableError();
  return api;
}

export function isCryptoAvailable(): boolean {
  return !!globalThis.crypto?.subtle && typeof globalThis.crypto.getRandomValues === "function";
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

/** Overwrite key material once it is no longer needed. Strings cannot be wiped,
 *  which is why keys are bytes wherever this file can choose. */
export function wipe(...buffers: Array<Uint8Array | null | undefined>): void {
  for (const buffer of buffers) buffer?.fill(0);
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In chunks: String.fromCharCode(...bytes) overflows the stack on big input.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Compare without telling, by the time it takes, where the first difference is. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function timingSafeEqualText(a: string, b: string): boolean {
  return timingSafeEqual(utf8(a), utf8(b));
}

/** The same PIN typed on another keyboard must give the same bytes. */
export function normalizePin(pin: string): string {
  return pin.normalize("NFKC");
}

export async function stretchPin(
  pin: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const secret = utf8(normalizePin(pin));
  try {
    const key = await subtle().importKey("raw", secret, "PBKDF2", false, ["deriveBits"]);
    const bits = await subtle().deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      key,
      KEY_BYTES * 8,
    );
    return new Uint8Array(bits);
  } finally {
    wipe(secret);
  }
}

export async function hmacSha256(
  key: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await subtle().importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle().sign("HMAC", imported, data));
}

/** HKDF-Expand for one 32-byte block: `secret` is already uniform. */
export async function expandKey(
  secret: Uint8Array<ArrayBuffer>,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const info = utf8(label);
  const block = new Uint8Array(info.length + 1);
  block.set(info);
  block[info.length] = 1;
  return hmacSha256(secret, block);
}

export async function importAesKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return subtle().importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Bytes a sealed text of `plainBytes` takes, before base64. */
export const sealedSize = (plainBytes: number): number => IV_BYTES + plainBytes + TAG_BYTES;

/** Encrypt under a fresh random IV. `context` is authenticated, not stored: a
 *  record moved to another place in the vault no longer opens. */
export async function seal(
  key: CryptoKey,
  plain: Uint8Array<ArrayBuffer>,
  context: string,
): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const sealed = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv, additionalData: utf8(context) }, key, plain),
  );
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64(out);
}

/** Null when the key is wrong or the record was changed; the two look alike. */
export async function open(
  key: CryptoKey,
  sealed: string,
  context: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const bytes = fromBase64(sealed);
    if (bytes.length < IV_BYTES + TAG_BYTES) return null;
    const plain = await subtle().decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES), additionalData: utf8(context) },
      key,
      bytes.subarray(IV_BYTES),
    );
    return new Uint8Array(plain);
  } catch (error) {
    if (error instanceof CryptoUnavailableError) throw error;
    return null;
  }
}

export async function sealJson(key: CryptoKey, value: unknown, context: string, padTo = 0): Promise<string> {
  let text = JSON.stringify(value);
  const size = utf8(text).length;
  // JSON ignores trailing spaces, so they hide how much a record holds.
  if (padTo > 0) text += " ".repeat((padTo - (size % padTo)) % padTo);
  return seal(key, utf8(text), context);
}

export async function openJson<T>(key: CryptoKey, sealed: string, context: string): Promise<T | null> {
  const plain = await open(key, sealed, context);
  if (!plain) return null;
  try {
    return JSON.parse(fromUtf8(plain)) as T;
  } catch {
    return null;
  } finally {
    wipe(plain);
  }
}

export const MIN_ITERATIONS = 600_000;
const MAX_ITERATIONS = 3_000_000;
const PROBE_ITERATIONS = 100_000;

/** Iterations that take about `targetMs` on this device: never below the floor,
 *  so a slow phone waits a little longer rather than being easier to guess. */
export async function calibrateIterations(targetMs = 600): Promise<number> {
  const salt = randomBytes(SALT_BYTES);
  // The first run also loads the engine; it would make the device look slow.
  await stretchPin("0", salt, 1_000);
  const started = performance.now();
  await stretchPin("0", salt, PROBE_ITERATIONS);
  const elapsed = Math.max(1, performance.now() - started);
  const wanted = Math.round((PROBE_ITERATIONS * targetMs) / elapsed / 10_000) * 10_000;
  return Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, wanted));
}
