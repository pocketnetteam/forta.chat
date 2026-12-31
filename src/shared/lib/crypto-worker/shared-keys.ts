/**
 * The AES keys one account shares with the participants of a chat for one block
 * height (Pcrypto's `eaa.aeskeys`). Pure computation for the crypto worker.
 *
 *   h_i  = PBKDF2(sha224(all participants' i-th public keys + block)), i = 0…11
 *   mine = Σ h_i · private_i
 *   key  = PBKDF2(mine · Σ h_i · theirPublic_i)
 *
 * In a private chat every message carries its own block height, so this runs once
 * per message and decides how long a history page takes to become readable.
 */
// @ts-expect-error — no types for create-hash
import createHash from "create-hash";
// @ts-expect-error — no types for pbkdf2
import pbkdf2 from "pbkdf2";

import { weightedPointSum } from "./weighted-point-sum";

export interface CryptoUser {
  id: string;
  keys: string[]; // hex public keys
}

/** Keys per account. Must match matrix-crypto.ts, like the salt. */
const KEYS_PER_USER = 12;
const SALT = "PR7srzZt4EfcNb3s27grgmiG8aB9vYNV82";
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export function hexFromBytes(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** `block` is always given by the caller and never 0: the worker cannot know
 *  the current height, and a made-up one would derive a wrong key. */
function keySetHash(users: CryptoUser[], num: number, block: number): bigint {
  const input = users.map((u) => u.keys[num]).join("") + block;
  const digest = pbkdf2.pbkdf2Sync(createHash("sha224").update(input).digest("hex"), SALT, 1, 32, "sha256");
  return BigInt("0x" + hexFromBytes(digest));
}

/** 64 rounds of HMAC-SHA512: 0.1 ms natively, 1.3 ms in JavaScript. */
async function stretch(secret: string): Promise<Uint8Array> {
  const bytes = new TextEncoder();
  const material = await crypto.subtle.importKey("raw", bytes.encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: bytes.encode(SALT), iterations: 64, hash: "SHA-512" }, material, 256);
  return new Uint8Array(bits);
}

export class SharedKeys {
  private readonly hashes: bigint[] = [];
  private mine = 0n;
  private readonly keys = new Map<string, Promise<Uint8Array>>();

  constructor(
    private readonly users: CryptoUser[],
    private readonly myId: string,
    privateKeys: string[],
    block: number,
  ) {
    for (let i = 0; i < KEYS_PER_USER; i++) {
      const hash = keySetHash(users, i, block);
      this.hashes.push(hash);
      this.mine = (this.mine + BigInt("0x" + privateKeys[i]) * hash) % CURVE_ORDER;
    }
  }

  /** The key shared with one participant, or undefined for ourselves and for
   *  somebody who is not in the list. Only this one is derived: a group message
   *  needs its sender's key, not the keys of all members. */
  keyFor(id: string): Promise<Uint8Array> | undefined {
    const user = id === this.myId ? undefined : this.users.find((u) => u.id === id);
    if (!user) return undefined;
    let key = this.keys.get(id);
    if (!key) {
      key = this.derive(user).catch((e) => {
        this.keys.delete(id);
        throw e;
      });
      this.keys.set(id, key);
    }
    return key;
  }

  private async derive(user: CryptoUser): Promise<Uint8Array> {
    // Published keys and their hashes are public, so the sum may be fast; the
    // product with our private scalar is the library's guarded multiply.
    const theirs = weightedPointSum(user.keys.slice(0, KEYS_PER_USER), this.hashes);
    return stretch(hexFromBytes(theirs.multiply(this.mine).toRawBytes(true)));
  }
}
