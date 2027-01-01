import { describe, expect, it } from "vitest";
import {
  MIN_ITERATIONS,
  calibrateIterations,
  expandKey,
  fromBase64,
  importAesKey,
  open,
  openJson,
  randomBytes,
  seal,
  sealJson,
  stretchPin,
  timingSafeEqual,
  timingSafeEqualText,
  toBase64,
  utf8,
  wipe,
} from "../crypto";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("vault crypto", () => {
  it("stretches a PIN with PBKDF2-HMAC-SHA256 (published test vector)", async () => {
    const bits = await stretchPin("password", utf8("salt"), 4096);
    expect(hex(bits)).toBe("c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
  });

  it("expands a key as HKDF does (RFC 5869, first block)", async () => {
    // Test case 3 of RFC 5869: the info is empty.
    const prk = Buffer.from("19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04", "hex");
    const block = await expandKey(new Uint8Array(prk), "");
    expect(hex(block)).toBe("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d");
  });

  it("opens what it sealed, and nothing that was moved, changed or cut", async () => {
    const key = await importAesKey(randomBytes(32));
    const sealed = await seal(key, utf8("secret"), "place A");
    expect(hex((await open(key, sealed, "place A"))!)).toBe(hex(utf8("secret")));
    expect(await open(key, sealed, "place B")).toBeNull();
    expect(await open(await importAesKey(randomBytes(32)), sealed, "place A")).toBeNull();
    const changed = fromBase64(sealed);
    changed[changed.length - 1] ^= 1;
    expect(await open(key, toBase64(changed), "place A")).toBeNull();
    expect(await open(key, sealed.slice(0, 20), "place A")).toBeNull();
    expect(await open(key, "not base64 §", "place A")).toBeNull();
  });

  it("never seals the same text to the same bytes", async () => {
    const key = await importAesKey(randomBytes(32));
    expect(await seal(key, utf8("same"), "x")).not.toBe(await seal(key, utf8("same"), "x"));
  });

  it("hides the size of a record behind its padding", async () => {
    const key = await importAesKey(randomBytes(32));
    const short = await sealJson(key, { a: 1 }, "x", 256);
    const long = await sealJson(key, { a: "ж".repeat(90) }, "x", 256);
    expect(short.length).toBe(long.length);
    expect(await openJson(key, long, "x")).toEqual({ a: "ж".repeat(90) });
  });

  it("compares without looking at where the difference is", () => {
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0]))).toBe(false);
    expect(timingSafeEqualText("123456", "123456")).toBe(true);
    expect(timingSafeEqualText("123456", "12345")).toBe(false);
  });

  it("wipes buffers and accepts missing ones", () => {
    const key = randomBytes(8);
    wipe(key, null, undefined);
    expect([...key]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("goes through base64 with big inputs", () => {
    const bytes = randomBytes(100_000 > 65_536 ? 65_536 : 0);
    expect(hex(fromBase64(toBase64(bytes)))).toBe(hex(bytes));
  });

  it("never asks a slow device for fewer iterations than the floor", async () => {
    expect(await calibrateIterations(0)).toBe(MIN_ITERATIONS);
    expect(MIN_ITERATIONS).toBeGreaterThanOrEqual(600_000);
  });
});
