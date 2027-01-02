/**
 * Σ weights[i] · points[i] on secp256k1 in one pass (Straus' method).
 *
 * Multiplying every point on its own costs 256 doublings each. Here all points
 * share one run of 256 doublings, and a few small multiples of every point are
 * kept between calls, because a chat uses the same published keys for every
 * message.
 *
 * VARIABLE TIME: for public numbers only (published keys and hashes of them).
 * Never pass a private key or anything derived from one.
 */
import { ProjectivePoint } from "@noble/secp256k1";

type Point = InstanceType<typeof ProjectivePoint>;

/** Digits are odd and between -31 and 31, so 16 multiples per point are kept. */
const WINDOW = 6;
/** 16 chat partners with 12 published keys each, about 0.7 MB. */
const MAX_TABLES = 192;

/** Published key (hex) → P, 3P, 5P … 31P. Least recently used first. */
const tables = new Map<string, Point[]>();

function oddMultiples(publicKey: string): Point[] {
  let table = tables.get(publicKey);
  if (table) {
    tables.delete(publicKey);
  } else {
    const point = ProjectivePoint.fromHex(publicKey);
    const twice = point.double();
    table = [point];
    while (table.length < 1 << (WINDOW - 2)) table.push(table[table.length - 1].add(twice));
    if (tables.size >= MAX_TABLES) tables.delete(tables.keys().next().value!);
  }
  tables.set(publicKey, table);
  return table;
}

/** Σ digits[i]·2^i === weight. Every digit is 0 or odd, and at least
 *  WINDOW - 1 zeros follow an odd one (width-w non-adjacent form). */
export function signedDigits(weight: bigint): Int8Array {
  const words = new Uint32Array(9);
  for (let i = 0; i < 8; i++) {
    words[i] = Number(weight & 0xffffffffn);
    weight >>= 32n;
  }
  const digits = new Int8Array(257);
  let carry = 0;
  let bit = 0;
  while (bit < 257) {
    const word = bit >>> 5;
    const shift = bit & 31;
    if (((words[word] >>> shift) & 1) === carry) {
      bit++;
      continue;
    }
    let window = words[word] >>> shift;
    if (shift + WINDOW > 32 && word < 8) window |= words[word + 1] << (32 - shift);
    let digit = (window & ((1 << WINDOW) - 1)) + carry;
    carry = digit >> (WINDOW - 1);
    digit -= carry << WINDOW;
    digits[bit] = digit;
    bit += WINDOW;
  }
  return digits;
}

/** Weights must be below 2^256. Throws on a malformed public key. */
export function weightedPointSum(publicKeys: string[], weights: bigint[]): Point {
  const multiples = publicKeys.map(oddMultiples);
  const digits = weights.map(signedDigits);
  let sum: Point | null = null;
  for (let bit = 256; bit >= 0; bit--) {
    if (sum) sum = sum.double();
    for (let i = 0; i < multiples.length; i++) {
      const digit = digits[i][bit];
      if (!digit) continue;
      const multiple = multiples[i][(Math.abs(digit) - 1) >> 1];
      const term = digit < 0 ? multiple.negate() : multiple;
      sum = sum ? sum.add(term) : term;
    }
  }
  return sum ?? ProjectivePoint.ZERO;
}
