// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildPairingRequest, forgetPairingRequest, hasAskedForPairing, hasPairingLink, hidePairingCode, isPairingCode, isPairingTemplate,
  pairingRequestRooms, pairingSystemMeta, parsePairingMessage, readPairingParams, rememberPairingRequest,
} from "./index";
import { PAIRING_ROOMS_KEY } from "./asked-rooms";
import { clearAccountLocalStorage } from "../clear-account-storage";

const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const ROOM = "!pair:matrix.test";
const ME = "PMe";
const COMPUTER = "PComputer";
const answer = (body: string, over: Partial<{ roomId: string; senderId: string; isOwn: boolean }> = {}) =>
  pairingSystemMeta({ roomId: ROOM, senderId: COMPUTER, isOwn: false, body, ...over });

beforeEach(() => localStorage.clear());

describe("the code", () => {
  it("is 22 characters of base64url", () => {
    expect(CODE).toHaveLength(22);
    expect(isPairingCode(CODE)).toBe(true);
    for (const bad of ["", CODE.slice(1), `${CODE}A`, `${CODE.slice(1)}+`, `${CODE.slice(1)}=`, `${CODE.slice(1)} `, `${CODE}\n`, null, 5]) {
      expect(isPairingCode(bad), String(bad)).toBe(false);
    }
  });

  it("goes out in the agreed text, and only a well-formed one does", () => {
    expect(buildPairingRequest(CODE)).toBe(`bastywin-pair:v1:${CODE}`);
    expect(() => buildPairingRequest("x\nhello")).toThrow();
  });

  it("is taken out of every decrypted text that has it", () => {
    expect(hidePairingCode(buildPairingRequest(CODE))).toBe("bastywin-pair:v1:");
    expect(hidePairingCode(`> <@x:y> bastywin-pair:v1:${CODE}\n\nwhat is this?`)).not.toContain(CODE);
    expect(hidePairingCode("an ordinary text")).toBe("an ordinary text");
  });
});

describe("the link", () => {
  const read = (query: string) => readPairingParams(new URLSearchParams(query));

  it("is read as format v1 or not at all", () => {
    expect(read(`ref=PComputer&bw=1&pair=${CODE}`)).toEqual({ code: CODE });
    for (const query of ["bw=1", `pair=${CODE}`, `bw=2&pair=${CODE}`, `bw=1&pair=${CODE}A`, "bw=1&pair=", `bw=&pair=${CODE}`]) {
      expect(read(query), query).toBe("damaged");
    }
    expect(read("ref=PComputer")).toBeNull();
  });

  it("is found in a text, whatever is wrong with it", () => {
    expect(hasPairingLink(`Scan https://forta.chat/invite?ref=P1&bw=1&pair=${CODE} please`)).toBe(true);
    expect(hasPairingLink("https://forta.chat/invite?pair=abc&bw=7")).toBe(true);
    expect(hasPairingLink("https://forta.chat/invite?ref=P1")).toBe(false);
    expect(hasPairingLink("https://shoes.test/?pair=2")).toBe(false);
  });
});

describe("the messages of format v1", () => {
  it("recognises a request with and without its code", () => {
    expect(parsePairingMessage(buildPairingRequest(CODE))).toEqual({ kind: "request" });
    expect(parsePairingMessage("bastywin-pair:v1:")).toEqual({ kind: "request" });
  });

  it("reads the answers of the computer with their sentence", () => {
    expect(parsePairingMessage("bastywin-pair-ok:v1\nThis phone can now give instructions."))
      .toEqual({ kind: "answer", answer: "ok", sentence: "This phone can now give instructions." });
    for (const reason of ["expired", "refused", "used", "wrong"]) {
      expect(parsePairingMessage(`bastywin-pair-no:v1:${reason}\r\nWhy.`))
        .toEqual({ kind: "answer", answer: reason, sentence: "Why." });
    }
  });

  it("takes an unknown reason, or none, for a general refusal", () => {
    expect(parsePairingMessage("bastywin-pair-no:v1:busy\nTry later.")).toEqual({ kind: "answer", answer: "other", sentence: "Try later." });
    expect(parsePairingMessage("bastywin-pair-no:v1")).toEqual({ kind: "answer", answer: "other", sentence: "" });
    // A name every object has must not pass for a known reason.
    expect(parsePairingMessage("bastywin-pair-no:v1:constructor")).toMatchObject({ answer: "other" });
  });

  it("leaves texts alone that only mention the words", () => {
    for (const text of [
      "", "hello", "I got bastywin-pair-ok:v1", " bastywin-pair-ok:v1", "bastywin-pair-ok:v1 yes", "bastywin-pair-ok:v2\nhi",
      "bastywin-pair-okay:v1", "bastywin-pair-no:v10", "bastywin-pair:v1: what is this?", `bastywin-pair:v1:${CODE}\nand more`,
    ]) expect(parsePairingMessage(text), text).toBeNull();
  });

  it("makes one short visible line of the computer's sentence", () => {
    const parsed = parsePairingMessage(`bastywin-pair-ok:v1\nline one\n\tline\u0000 two\u202Etxt.exe\u200B${"x".repeat(500)}`);
    expect(parsed).toMatchObject({ kind: "answer", answer: "ok" });
    const { sentence } = parsed as { sentence: string };
    expect(sentence.startsWith("line one line two txt.exe x")).toBe(true);
    expect(Array.from(sentence)).toHaveLength(200);
  });
});

describe("the line in the chat", () => {
  it("shows a request without its code, whoever sent it", () => {
    const own = pairingSystemMeta({ roomId: ROOM, senderId: ME, isOwn: true, body: buildPairingRequest(CODE) });
    expect(own).toEqual({ template: "system.bastywinRequest", senderAddr: ME });
    expect(JSON.stringify(own)).not.toContain(CODE);
    expect(answer("bastywin-pair:v1:")).toMatchObject({ template: "system.bastywinRequest" });
  });

  it("says Connected only in a chat where this account asked", () => {
    expect(answer("bastywin-pair-ok:v1\nHi")).toEqual({ template: "system.bastywinNotice", senderAddr: COMPUTER });

    pairingSystemMeta({ roomId: ROOM, senderId: ME, isOwn: true, body: "bastywin-pair:v1:" });
    expect(answer("bastywin-pair-ok:v1\nHi"))
      .toEqual({ template: "system.bastywinConnected", senderAddr: COMPUTER, extra: { answer: "ok", sentence: "Hi" } });
    expect(answer("bastywin-pair-ok:v1", { roomId: "!other:matrix.test" })).toMatchObject({ template: "system.bastywinNotice" });
    expect(answer("bastywin-pair-ok:v1", { senderId: ME, isOwn: true })).toMatchObject({ template: "system.bastywinNotice" });
  });

  it("does not take somebody else's request for ours", () => {
    answer("bastywin-pair:v1:");
    expect(hasAskedForPairing(ROOM)).toBe(false);
  });

  it("has its own wording for every reason and keeps the sentence out of it", () => {
    rememberPairingRequest(ROOM);
    const templates = ["ok:v1", "no:v1:expired", "no:v1:refused", "no:v1:used", "no:v1:wrong", "no:v1:whatever"]
      .map((kind) => answer(`bastywin-pair-${kind}\nCall this number`)!.template);
    expect(new Set(templates).size).toBe(6);
    for (const template of templates) {
      expect(template).not.toContain("Call");
      expect(isPairingTemplate(template)).toBe(true);
    }
    expect(isPairingTemplate("system.joined")).toBe(false);
    expect(isPairingTemplate(undefined)).toBe(false);
  });

  it("is not made for ordinary texts", () => {
    expect(answer("hello")).toBeNull();
  });
});

describe("the chats that were asked", () => {
  it("are kept across a restart, newest first, and not without end", () => {
    for (let i = 0; i < 30; i++) rememberPairingRequest(`!${i}:s`);
    rememberPairingRequest("!15:s");
    expect(hasAskedForPairing("!29:s")).toBe(true);
    expect(hasAskedForPairing("!15:s")).toBe(true);
    expect(hasAskedForPairing("!0:s")).toBe(false);
    expect(JSON.parse(localStorage.getItem(PAIRING_ROOMS_KEY)!)).toHaveLength(20);
  });

  it("are forgotten one by one, and all of them with the account", () => {
    rememberPairingRequest("!a:x");
    rememberPairingRequest("!b:x");
    forgetPairingRequest("!b:x");
    expect(pairingRequestRooms()).toEqual(["!a:x"]);
    clearAccountLocalStorage();
    expect(hasAskedForPairing("!a:x")).toBe(false);
  });

  it("survive a damaged value", () => {
    for (const value of ["{", "null", "{\"a\":1}", "[1,null]"]) {
      localStorage.setItem(PAIRING_ROOMS_KEY, value);
      expect(hasAskedForPairing(ROOM)).toBe(false);
      rememberPairingRequest(ROOM);
      expect(hasAskedForPairing(ROOM)).toBe(true);
    }
  });
});
