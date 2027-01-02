import { ProjectivePoint, utils } from "@noble/secp256k1";
// @ts-expect-error — no types for create-hash
import createHash from "create-hash";
// @ts-expect-error — no types for pbkdf2
import pbkdf2 from "pbkdf2";
import { describe, expect, it } from "vitest";

import { hexFromBytes, SharedKeys, type CryptoUser } from "./shared-keys";
import { signedDigits, weightedPointSum } from "./weighted-point-sum";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SALT = "PR7srzZt4EfcNb3s27grgmiG8aB9vYNV82";

interface Account extends CryptoUser { privates: string[] }

function account(id: string): Account {
  const secrets = Array.from({ length: 12 }, () => utils.randomPrivateKey());
  return {
    id,
    keys: secrets.map((s) => hexFromBytes(ProjectivePoint.fromPrivateKey(s).toRawBytes(true))),
    privates: secrets.map((s) => hexFromBytes(s)),
  };
}
const publicPart = ({ id, keys }: Account): CryptoUser => ({ id, keys });

/** Pcrypto's derivation step by step, as every other client computes it. */
function reference(users: CryptoUser[], me: Account, peerId: string, block: number): string {
  const hash = (i: number): bigint => BigInt("0x" + pbkdf2.pbkdf2Sync(
    createHash("sha224").update(users.map((u) => u.keys[i]).join("") + block).digest("hex"),
    SALT, 1, 32, "sha256").toString("hex"));
  const peer = users.find((u) => u.id === peerId)!;
  let sum = ProjectivePoint.ZERO;
  let mine = 0n;
  for (let i = 0; i < 12; i++) {
    sum = sum.add(ProjectivePoint.fromHex(peer.keys[i]).multiply(hash(i)));
    mine = (mine + BigInt("0x" + me.privates[i]) * hash(i)) % N;
  }
  return pbkdf2.pbkdf2Sync(sum.multiply(mine).toHex(true), SALT, 64, 32, "sha512").toString("hex");
}

describe("SharedKeys", () => {
  const [alice, bob, carol, dave] = ["a1", "b2", "c3", "d4"].map(account);

  it("derives the key every other client derives, for any member count, order and block", async () => {
    const lists = [[alice, bob], [bob, alice], [dave, alice, carol, bob]];
    for (const [n, list] of lists.entries()) {
      const users = list.map(publicPart);
      for (const block of [10, 4_675_600 + n]) {
        for (const me of list) {
          const keys = new SharedKeys(users, me.id, me.privates, block);
          for (const peer of list) {
            if (peer === me) continue;
            const key = hexFromBytes((await keys.keyFor(peer.id))!);
            expect(key).toBe(reference(users, me, peer.id, block));
          }
        }
      }
    }
  });

  it("gives both sides the same key and another one for another block", async () => {
    const users = [alice, bob].map(publicPart);
    const key = async (me: Account, peer: Account, block: number) =>
      hexFromBytes((await new SharedKeys(users, me.id, me.privates, block).keyFor(peer.id))!);
    expect(await key(alice, bob, 777)).toBe(await key(bob, alice, 777));
    expect(await key(alice, bob, 777)).not.toBe(await key(alice, bob, 778));
  });

  it("has no key for ourselves or for somebody outside the list", () => {
    const keys = new SharedKeys([alice, bob].map(publicPart), alice.id, alice.privates, 5);
    expect(keys.keyFor(alice.id)).toBeUndefined();
    expect(keys.keyFor(carol.id)).toBeUndefined();
  });

  it("derives only the key that is asked for", async () => {
    // A big group used to pay for all members at the first message of one sender.
    // The malformed key would throw if anything but bob's key were computed.
    const broken: CryptoUser = { id: "e5", keys: Array.from({ length: 12 }, () => "02" + "ff".repeat(32)) };
    const users = [publicPart(alice), publicPart(bob), broken];
    const keys = new SharedKeys(users, alice.id, alice.privates, 10);
    expect(hexFromBytes((await keys.keyFor(bob.id))!)).toBe(reference(users, alice, bob.id, 10));
    await expect(keys.keyFor(broken.id)).rejects.toThrow();
  });
});

describe("weightedPointSum", () => {
  const me = account("x");
  const naive = (keys: string[], weights: bigint[]) => keys.reduce(
    (sum, key, i) => (weights[i] ? sum.add(ProjectivePoint.fromHex(key).multiply(weights[i])) : sum),
    ProjectivePoint.ZERO);

  it("equals the sum of single multiplications, also at the edges of the range", () => {
    const random = () => BigInt("0x" + hexFromBytes(utils.randomPrivateKey()));
    const edges = [0n, 1n, 2n, 31n, 32n, 33n, 63n, 64n, 1n << 255n, N - 1n, N - 2n, (1n << 128n) - 1n];
    for (const weights of [edges, [...edges].reverse(), ...Array.from({ length: 20 }, () => me.keys.map(random))]) {
      expect(weightedPointSum(me.keys, weights).equals(naive(me.keys, weights))).toBe(true);
    }
  });

  it("handles repeated keys and terms that cancel out", () => {
    const [p] = me.keys;
    const minusP = ProjectivePoint.fromHex(p).negate().toHex(true);
    expect(weightedPointSum([p, p], [5n, 9n]).equals(ProjectivePoint.fromHex(p).multiply(14n))).toBe(true);
    expect(weightedPointSum([p, minusP], [77n, 77n]).equals(ProjectivePoint.ZERO)).toBe(true);
    expect(weightedPointSum([p], [0n]).equals(ProjectivePoint.ZERO)).toBe(true);
  });

  it("stays correct when more keys were used than it remembers", () => {
    const first = me.keys[0];
    const expected = weightedPointSum([first], [12345n]);
    for (let n = 1; n <= 200; n++) {
      weightedPointSum([ProjectivePoint.BASE.multiply(BigInt(n)).toHex(true)], [3n]);
    }
    expect(weightedPointSum([first], [12345n]).equals(expected)).toBe(true);
  });

  it("splits every weight into sparse odd digits that add up to it", () => {
    const weights = [0n, 1n, 31n, 32n, 33n, 0xffffffffn, 1n << 32n, N - 1n, (1n << 256n) - 1n, 0x5555n << 200n];
    for (let i = 0; i < 200; i++) weights.push(BigInt("0x" + hexFromBytes(utils.randomPrivateKey())));
    for (const weight of weights) {
      const digits = signedDigits(weight);
      let value = 0n;
      for (let bit = digits.length - 1; bit >= 0; bit--) value = value * 2n + BigInt(digits[bit]);
      expect(value).toBe(weight);
      const used = [...digits.keys()].filter((bit) => digits[bit]);
      expect(used.every((bit) => Math.abs(digits[bit]) % 2 === 1 && Math.abs(digits[bit]) < 32)).toBe(true);
      expect(used.every((bit, i) => !i || bit - used[i - 1] >= 6)).toBe(true);
    }
  });
});
