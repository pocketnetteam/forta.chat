import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAddressFromPubKey } from "@/entities/auth/lib/get-address-from-pub-key";
import { createKeyPair } from "@/entities/auth/model/key-pair";
import { provesSavedKey } from "../key-check";

/** With the library the app itself signs in with. The phrases are the published
 *  test vectors of BIP39: they belong to nobody. */
const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const OTHER_PHRASE = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above";
let account: { address: string; privateKey: string };
let wif: string;

beforeAll(async () => {
  vi.stubGlobal("window", globalThis);
  // The Buffer of the page: the library does not know the one of Node.
  vi.stubGlobal("Buffer", (await import("buffer/")).Buffer);
  runInThisContext(readFileSync(resolve(process.cwd(), "public/js/lib/pocketnet/btc17.js"), "utf-8"));
  const pair = createKeyPair(PHRASE);
  account = { address: getAddressFromPubKey(pair.publicKey)!, privateKey: pair.privateKey.toString("hex") };
  wif = bitcoin.ECPair.fromPrivateKey(pair.privateKey).toWIF() as string;
});
afterAll(() => vi.unstubAllGlobals());

describe("showing that a key is saved", () => {
  it("takes the words, the whole key in both forms, and the end of either", () => {
    expect(account.privateKey).toMatch(/^[0-9a-f]{64}$/);
    for (const typed of [
      PHRASE,
      `  ${PHRASE.replace(/ /g, "\n ").toUpperCase()} `,
      account.privateKey,
      ` ${account.privateKey}\n`,
      wif,
      account.privateKey.slice(-6),
      account.privateKey.slice(-6).toUpperCase(),
      wif.slice(-6),
    ]) {
      expect(provesSavedKey(typed, account), typed.slice(0, 12)).toBe(true);
    }
  });

  it("refuses everything else, and never throws", () => {
    const strangerKey = createKeyPair(OTHER_PHRASE).privateKey.toString("hex");
    for (const typed of [
      "",
      "   ",
      OTHER_PHRASE,
      strangerKey,
      strangerKey.slice(-6),
      account.privateKey.slice(0, 6),
      account.privateKey.slice(-5),
      account.address,
      PHRASE.split(" ").slice(0, 11).join(" "),
      "not a key at all",
    ]) {
      expect(provesSavedKey(typed, account), JSON.stringify(typed)).toBe(false);
    }
    expect(provesSavedKey("", { ...account, privateKey: "" })).toBe(false);
  });
});
