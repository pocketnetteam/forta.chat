import { describe, expect, it } from "vitest";
import { classifyScan, scanKey } from "./classify-scan";
import { buildInviteUrl, buildJoinUrl } from "@/shared/lib/invite-link";

const PERSON = "PQ8AiCHJaTZAThr2TnpkQYDyVd1Hidq4PM";
const ME = "PLJvEixJkj85y4uT12o8Xrjh9FhYLbqdMk";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const PAIRING = `https://forta.chat/invite?ref=${PERSON}&bw=1&pair=${CODE}`;
const ROOM = "!abcdef123:matrix.pocketnet.app";
const HEX_KEY = "1e99423a4ed27608a15a2616a2b0e9e52ced330ac530edcc32c8ffc6a526aedd";
const WIF = "5J3mBbAH58CpQ3Y5RNJpUKPE62SQ5tfcvU2JpbnkeyhfsYB1Jcn";
const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";

const kind = (text: string) => classifyScan(text, ME).kind;

describe("classifyScan — ours", () => {
  it("knows a person by every form of the invite link, a bare address and a Bastyon profile link", () => {
    for (const text of [
      buildInviteUrl(PERSON), `  ${buildInviteUrl(PERSON)}\n`, `https://www.forta.chat/#/invite?ref=${PERSON}`, `forta://invite?ref=${PERSON}`,
      `HTTPS://FORTA.CHAT/invite?ref=${PERSON}`, PERSON, `https://bastyon.com/author?address=${PERSON}`,
    ]) expect(classifyScan(text, ME), text).toEqual({ kind: "person", address: PERSON });
  });

  it("knows Bastywin on a computer by format v1", () => {
    expect(PAIRING.length).toBeLessThan(120);
    expect(classifyScan(PAIRING, ME)).toEqual({ kind: "pairing", address: PERSON, code: CODE });
    expect(classifyScan(PAIRING.replace("https://forta.chat", "forta:/"), ME)).toEqual({ kind: "pairing", address: PERSON, code: CODE });
  });

  it("never takes a damaged pairing link for an ordinary invite", () => {
    for (const text of [
      PAIRING.slice(0, -1), `${PAIRING}A`, PAIRING.replace("bw=1", "bw=2"), PAIRING.replace("&bw=1", ""),
      PAIRING.replace(/&pair=.*/, ""), PAIRING.replace(CODE, ""), PAIRING.replace(CODE, `${CODE.slice(1)}%0A`),
    ]) expect(kind(text), text).toBe("damaged");
  });

  it("recognises the person's own code", () => {
    expect(classifyScan(buildInviteUrl(ME), ME)).toEqual({ kind: "self" });
    expect(classifyScan(ME, ME)).toEqual({ kind: "self" });
  });

  it("knows a group link", () => {
    expect(classifyScan(buildJoinUrl(ROOM), ME)).toEqual({ kind: "join", roomId: ROOM });
    expect(classifyScan(`https://bastyon.com/welcome?publicroom=${encodeURIComponent(ROOM)}`, ME)).toEqual({ kind: "join", roomId: ROOM });
  });

  it("says damaged for a cut or crafted link of ours", () => {
    for (const text of [
      "", "   ", "\u200b\u0000", "https://forta.chat/invite", "https://forta.chat/invite?ref=PQ8Ai", `https://forta.chat/invite?ref=${PERSON}<script>`,
      `https://forta.chat/invite?ref=../../${PERSON}`, "https://forta.chat/join?room=x", "forta://whatever", "https://forta.chat/#/invite?ref=",
      `https://forta.chat/invite?ref=${PERSON}&x=${"a".repeat(2000)}`, "x".repeat(5000),
    ]) expect(kind(text), text.slice(0, 60)).toBe("damaged");
  });
});

describe("classifyScan — a sign-in code or a key", () => {
  it.each([
    ["the sign-in code", `private:${WIF}`], ["with a hex key", `private:${HEX_KEY}`], ["with a phrase", `private:${PHRASE}`],
    ["in capitals", `PRIVATE:${WIF}`], ["with spaces", `  private : ${WIF} `], ["with hidden characters", `pri\u200bvate\u0000:${WIF.slice(0, 9)}\u2060${WIF.slice(9)}`], ["beside other words", `my wallet=${WIF}; keep it`],
    ["inside a link", `https://forta.chat/login?private:${WIF}`], ["inside an invite", `https://forta.chat/invite?ref=${PERSON}&k=private%3A${WIF}`],
    ["a bare WIF key", WIF], ["a bare hex key", HEX_KEY], ["a 0x key", `0x${HEX_KEY.toUpperCase()}`], ["a recovery phrase", PHRASE],
    ["a phrase over several lines", PHRASE.split(" ").join("\n")], ["an extended key", `xprv${"9".repeat(107)}`],
  ])("%s is only 'secret', without any of it", (_name, text) => {
    const scan = classifyScan(text, ME);
    expect(scan).toEqual({ kind: "secret" });
    expect(scanKey(scan)).toBe("secret");
  });

  it("is not seen in ordinary texts", () => {
    expect(kind("Meet me at the station at nine, bring the blue bag and two tickets")).toBe("text");
    expect(kind(buildInviteUrl(PERSON))).toBe("person");
  });
});

describe("classifyScan — everything else", () => {
  it("shows the real host of a look-alike link", () => {
    expect(classifyScan(`https://f\u043ErtA.chat/invite?ref=${PERSON}`, ME)).toMatchObject({ kind: "link", host: "xn--frta-55d.chat" });
    expect(classifyScan(`https://forta.chat@evil.example/invite?ref=${PERSON}`, ME)).toMatchObject({ kind: "link", host: "evil.example" });
    for (const host of ["forta.chat.evil.example", "forta-chat.com", "xforta.chat", "forta.chat:8443", "user@forta.chat"]) {
      expect(kind(`https://${host}/invite?ref=${PERSON}`), host).not.toBe("person");
    }
    expect(kind(`http://forta.chat/invite?ref=${PERSON}`)).toBe("link");
  });

  it("offers only web addresses as links", () => {
    expect(classifyScan("https://example.com/a?b=c", ME)).toEqual({ kind: "link", url: "https://example.com/a?b=c", host: "example.com" });
    for (const text of ["javascript:alert(1)", "intent://x#Intent;scheme=tel;end", "tel:+123", "data:text/html,hi", "file:///etc/passwd", "WIFI:S:home;P:12345;;", "ftp://x.y"]) {
      expect(classifyScan(text, ME)).toEqual({ kind: "text", text });
    }
  });

  it("hides nothing of a text and keeps its lines", () => {
    expect(classifyScan("abc\u202Egnp.exe\r\n\u200Bline 2\n", ME)).toEqual({ kind: "text", text: "abc gnp.exe\n line 2" });
  });

  it("shows a link as it will be opened, and offers none with hidden characters", () => {
    expect(classifyScan("https://example.com/\u043Ea", ME)).toMatchObject({ url: "https://example.com/%D0%BEa" });
    expect(kind("https://example.com/a\u202Eb")).toBe("text");
  });

  it("tells one code from another by a key without the pairing code", () => {
    expect(scanKey(classifyScan(PAIRING, ME))).not.toContain(CODE);
    expect(scanKey(classifyScan(PERSON, ME))).not.toBe(scanKey(classifyScan(PAIRING, ME)));
    expect(scanKey(classifyScan("a", ME))).not.toBe(scanKey(classifyScan("b", ME)));
  });
});
