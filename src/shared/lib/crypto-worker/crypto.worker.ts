/**
 * Crypto Web Worker — handles all heavy E2EE computations off the main thread.
 *
 * Moved here: the key derivation (shared-keys.ts), AES-SIV decrypt/encrypt, file decrypt.
 * The main thread sends serialized crypto parameters; this worker returns results.
 *
 * No DOM, no Vue, no Matrix SDK — pure computation only.
 */

// MUST be first import — sets global/window/process before Node.js packages load.
// ES modules evaluate side-effect imports in declaration order.
import "./worker-polyfills";

import * as miscreant from "miscreant";

import { decryptFileBuffer } from "./file-cipher";
import { hexFromBytes, SharedKeys, type CryptoUser } from "./shared-keys";

// ---------------------------------------------------------------------------
// AES-SIV helpers (ported from matrix-crypto.ts)
// ---------------------------------------------------------------------------

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

/** Computes the MAC of an empty message only once.
 *
 *  Pcrypto passes its 32-byte nonce where AES-SIV expects a LIST of byte
 *  strings, so each of the 32 bytes counts as one empty string. Every client
 *  does this, so it is the wire format. All 32 MACs are equal, and each one
 *  costs a native crypto call: 11 calls per message are left instead of 42. */
class EmptyMacOnce implements miscreant.IMACLike {
  private fed = false;
  private emptyMac: Uint8Array | null = null;

  constructor(private readonly mac: miscreant.IMACLike) {}

  reset(): this {
    this.fed = false;
    this.mac.reset();
    return this;
  }

  clear(): void {
    this.mac.clear();
    this.emptyMac = null;
  }

  async update(data: Uint8Array): Promise<this> {
    // `!length`: also true for a nonce byte, which is a number.
    if (!data.length) return this;
    this.fed = true;
    await this.mac.update(data);
    return this;
  }

  async finish(): Promise<Uint8Array> {
    if (this.fed) return this.mac.finish();
    return (this.emptyMac ??= await this.mac.finish());
  }
}

/** SIV.importKey(keyData, "AES-SIV") with the MAC wrapped. */
async function importSivKey(keyData: Uint8Array): Promise<miscreant.SIV> {
  const provider = new miscreant.WebCryptoProvider();
  const half = keyData.length / 2;
  const [mac, ctr] = await Promise.all([
    miscreant.CMAC.importKey(provider, keyData.subarray(0, half)),
    provider.importCTRKey(keyData.subarray(half)),
  ]);
  return new miscreant.SIV(new EmptyMacOnce(mac), ctr);
}

async function aesSivDecrypt(
  keyData: Uint8Array,
  encrypted: string,
  nonce: string,
): Promise<string> {
  const key = await importSivKey(keyData);
  const enc = base64ToUint8(encrypted);
  const n = base64ToUint8(nonce);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plaintext = await key.open(enc, n as any);
  return new TextDecoder().decode(plaintext);
}

async function aesSivEncrypt(
  keyData: Uint8Array,
  text: string,
): Promise<{ encrypted: string; nonce: string }> {
  const key = await importSivKey(keyData);
  const plaintext = new TextEncoder().encode(text);
  const nonce = new Uint8Array(32);
  crypto.getRandomValues(nonce);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ciphertext = await key.seal(plaintext, nonce as any);
  return {
    encrypted: uint8ToBase64(new Uint8Array(ciphertext)),
    nonce: uint8ToBase64(nonce),
  };
}

// ---------------------------------------------------------------------------
// Key cache (same as matrix-crypto.ts but worker-local)
// ---------------------------------------------------------------------------

const keyCache = new Map<string, SharedKeys>();
const KEY_CACHE_MAX = 128;

/** The derived keys depend on WHO derives them (myId → our private keys) and
 *  on every participant's published keys, not just on the id list: without
 *  myId, a second account in the same session got the first account's map
 *  (`{peer: K}` instead of `{us: K}`) and failed with `emptykey` for good;
 *  without the keys, a re-published key set kept serving the stale derivation.
 *  The original's persistent cache is per account too (lcachekey + user id). */
function cacheKeyFor(users: CryptoUser[], myId: string, block: number): string {
  return `${myId}|${block}|${users.map((u) => `${u.id}:${u.keys.join(",")}`).join(";")}`;
}

function getCachedKeys(
  users: CryptoUser[],
  myId: string,
  privateKeys: string[],
  block: number,
): SharedKeys {
  const cacheKey = cacheKeyFor(users, myId, block);
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  const keys = new SharedKeys(users, myId, privateKeys, block);

  if (keyCache.size >= KEY_CACHE_MAX) {
    const firstKey = keyCache.keys().next().value;
    if (firstKey !== undefined) keyCache.delete(firstKey);
  }
  keyCache.set(cacheKey, keys);

  return keys;
}

/** Evict a poisoned/stale cache entry so the next attempt re-derives the key
 *  from scratch instead of repeatedly failing against the same bad value.
 *  Mirrors the already-fixed main-thread fallback in matrix-crypto.ts
 *  (_decrypt) — see the schema v19 `aeskeys` cache-collision migration for
 *  the production incident this addresses: a wrong derived key silently
 *  cached here would fail every retry identically until the worker itself
 *  restarted or the LRU cap cycled it out. */
function evictCachedKeys(users: CryptoUser[], myId: string, block: number): void {
  keyCache.delete(cacheKeyFor(users, myId, block));
}

// ---------------------------------------------------------------------------
// Message handler
// ---------------------------------------------------------------------------

export interface DecryptRequest {
  id: number;
  type: "decrypt";
  /** The chat the message belongs to, see FocusRequest. */
  room: string;
  users: CryptoUser[];
  myId: string;
  privateKeys: string[];
  targetUserId: string;
  encData: { encrypted: string; nonce: string };
  time: number;
  block: number;
}

export interface EncryptRequest {
  id: number;
  type: "encrypt";
  users: CryptoUser[];
  myId: string;
  privateKeys: string[];
  targetUserId: string;
  text: string;
  time: number;
  block: number;
}

export interface ComputeKeysRequest {
  id: number;
  type: "computeKeys";
  users: CryptoUser[];
  myId: string;
  privateKeys: string[];
  block: number;
}

/** File-attachment decrypt (PBKDF2 + AES-CBC, see file-cipher.ts). `data` is
 *  posted as a Transferable, and the decrypted buffer is transferred back —
 *  no structured-clone copies of multi-megabyte media (WEE-92). */
export interface DecryptFileRequest {
  id: number;
  type: "decryptFile";
  data: ArrayBuffer;
  secret: string;
}

export type WorkerRequest =
  | DecryptRequest
  | EncryptRequest
  | ComputeKeysRequest
  | DecryptFileRequest;

/** The chat on screen changed (null: none is open). Its messages are read
 *  before those of other chats, also the ones that wait already. No answer. */
export interface FocusRequest {
  type: "focus";
  room: string | null;
}

export interface WorkerResponse {
  id: number;
  result?: unknown;
  error?: string;
}

interface Waiting {
  msg: WorkerRequest;
  done: () => void;
}

/** Text requests wait here and are answered one at a time: sends first, then
 *  the chat on screen, then the rest in the order they came.
 *
 *  Each request hands the thread back at every native crypto call. Run side by
 *  side, a page of 50 messages would finish all at once, the newest no earlier
 *  than the oldest — and a message being sent would wait behind the whole page.
 *  After hours offline hundreds of messages of other chats wait here. */
const waiting: Waiting[] = [];
let answering = false;
let focus: string | null = null;

const isSend = ({ msg }: Waiting) => msg.type === "encrypt";
const isOnScreen = ({ msg }: Waiting) => msg.type === "decrypt" && msg.room === focus;

function takeNext(): Waiting | undefined {
  let next = waiting.findIndex(isSend);
  if (next < 0) next = waiting.findIndex(isOnScreen);
  return waiting.splice(Math.max(next, 0), 1)[0];
}

async function answerAll(): Promise<void> {
  answering = true;
  for (let next; (next = takeNext()); ) {
    await handle(next.msg);
    next.done();
  }
  answering = false;
}

self.onmessage = (e: MessageEvent<WorkerRequest | FocusRequest>) => {
  const msg = e.data;
  if (msg.type === "focus") {
    focus = msg.room;
    return;
  }
  // Files are decrypted natively, off this thread: they need no turn.
  if (msg.type === "decryptFile") return handle(msg);
  return new Promise<void>((done) => {
    waiting.push({ msg, done });
    if (!answering) void answerAll();
  });
};

/** Never rejects: every outcome is posted back. */
async function handle(msg: WorkerRequest): Promise<void> {
  try {
    switch (msg.type) {
      case "decrypt": {
        const keys = getCachedKeys(msg.users, msg.myId, msg.privateKeys, msg.block);
        const key = await keys.keyFor(msg.targetUserId);
        if (!key) {
          (self as unknown as Worker).postMessage({
            id: msg.id,
            error: "emptykey",
          } satisfies WorkerResponse);
          return;
        }
        let result;
        try {
          result = await aesSivDecrypt(key, msg.encData.encrypted, msg.encData.nonce);
        } catch (decryptErr) {
          // A wrong/stale cached key must not poison every future retry —
          // evict it here (outer catch below still reports the failure).
          evictCachedKeys(msg.users, msg.myId, msg.block);
          throw decryptErr;
        }
        (self as unknown as Worker).postMessage({
          id: msg.id,
          result,
        } satisfies WorkerResponse);
        break;
      }
      case "encrypt": {
        const keys = getCachedKeys(msg.users, msg.myId, msg.privateKeys, msg.block);
        const key = await keys.keyFor(msg.targetUserId);
        if (!key) {
          (self as unknown as Worker).postMessage({
            id: msg.id,
            error: "emptykey",
          } satisfies WorkerResponse);
          return;
        }
        const result = await aesSivEncrypt(key, msg.text);
        (self as unknown as Worker).postMessage({
          id: msg.id,
          result,
        } satisfies WorkerResponse);
        break;
      }
      case "computeKeys": {
        const keys = getCachedKeys(msg.users, msg.myId, msg.privateKeys, msg.block);
        // Convert Uint8Array values to hex for serialization
        const serialized: Record<string, string> = {};
        for (const { id } of msg.users) {
          const key = await keys.keyFor(id);
          if (key) serialized[id] = hexFromBytes(key);
        }
        (self as unknown as Worker).postMessage({
          id: msg.id,
          result: serialized,
        } satisfies WorkerResponse);
        break;
      }
      case "decryptFile": {
        const decrypted = await decryptFileBuffer(msg.data, msg.secret);
        // Transfer the result buffer back — zero-copy for large media.
        (self as unknown as Worker).postMessage(
          { id: msg.id, result: decrypted } satisfies WorkerResponse,
          [decrypted],
        );
        break;
      }
    }
  } catch (err) {
    // WebCrypto rejects AES-CBC failures with a DOMException whose message is
    // often EMPTY — an empty string is falsy and would be treated as success
    // by the bridge, resolving the request with `undefined` (WEE-92 C1).
    // Always send a non-empty error string.
    const message =
      err instanceof Error
        ? err.message || err.name || "worker operation failed"
        : String(err) || "worker operation failed";
    (self as unknown as Worker).postMessage({
      id: msg.id,
      error: message,
    } satisfies WorkerResponse);
  }
}
