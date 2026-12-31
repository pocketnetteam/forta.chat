import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { OldChromiumUrl } from "@/test-utils/old-chromium-url";
import { parseInviteUrl, parseJoinUrl, parseDeepLink } from "./parse-invite-url";

const VALID_ADDR = "PMyAddress1234567890ABCDEFGHIJKLMN";
const ROOM_ID = "!abcdef123:matrix.pocketnet.app";

describe("parseInviteUrl", () => {
  it("parses https path-based invite URL (App Links)", () => {
    expect(parseInviteUrl(`https://forta.chat/invite?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("parses https hash-based invite URL (Vue hash router)", () => {
    expect(parseInviteUrl(`https://forta.chat/#/invite?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("parses https hash-based invite URL with no leading slash", () => {
    expect(parseInviteUrl(`https://forta.chat#/invite?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("parses www.forta.chat variant", () => {
    expect(parseInviteUrl(`https://www.forta.chat/invite?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("parses custom scheme forta://invite?ref=", () => {
    expect(parseInviteUrl(`forta://invite?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("tolerates trailing slash on invite path", () => {
    expect(parseInviteUrl(`https://forta.chat/invite/?ref=${VALID_ADDR}`)).toEqual({
      address: VALID_ADDR,
    });
  });

  it("returns null for missing ref param", () => {
    expect(parseInviteUrl("https://forta.chat/invite")).toBeNull();
  });

  it("returns null for empty ref param", () => {
    expect(parseInviteUrl("https://forta.chat/invite?ref=")).toBeNull();
  });

  it("returns null for non-invite path", () => {
    expect(parseInviteUrl(`https://forta.chat/somewhere?ref=${VALID_ADDR}`)).toBeNull();
  });

  it("returns null for unknown host", () => {
    expect(parseInviteUrl(`https://evil.com/invite?ref=${VALID_ADDR}`)).toBeNull();
  });

  it("returns null for malformed URL", () => {
    expect(parseInviteUrl("not a url")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseInviteUrl("")).toBeNull();
  });

  it("rejects ref that is not bastyon address shape (too short)", () => {
    expect(parseInviteUrl("https://forta.chat/invite?ref=abc")).toBeNull();
  });

  it("rejects ref with unsafe characters", () => {
    expect(parseInviteUrl("https://forta.chat/invite?ref=<script>")).toBeNull();
  });

  it("rejects ref with percent-encoded control bytes", () => {
    // `%0A` decodes to `\n`, which fails the alphanumeric regex — even though
    // the raw URL parses. Guards against a homeserver injecting newline-laden
    // directory results into Vue template interpolation.
    expect(parseInviteUrl("https://forta.chat/invite?ref=P%0AAddress1234567890ABCDEFGHIJKL")).toBeNull();
  });
});

describe("parseJoinUrl", () => {
  it("parses https path-based join URL", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`https://forta.chat/join?room=${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("parses hash-based join URL", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`https://forta.chat/#/join?room=${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("parses custom scheme forta://join?room=", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`forta://join?room=${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("parses forta://room/<id> path form (Electron Phase 2)", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`forta://room/${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("parses https://forta.chat/room/<id> path form", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`https://forta.chat/room/${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("parses forta://room?room=<id> query form", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseJoinUrl(`forta://room?room=${encoded}`)).toEqual({
      roomId: ROOM_ID,
    });
  });

  it("returns null for missing room param", () => {
    expect(parseJoinUrl("https://forta.chat/join")).toBeNull();
  });

  it("returns null for invalid roomId shape", () => {
    expect(parseJoinUrl("https://forta.chat/join?room=notaroom")).toBeNull();
  });

  it("returns null for non-forta host", () => {
    expect(parseJoinUrl(`https://evil.com/join?room=${encodeURIComponent(ROOM_ID)}`)).toBeNull();
  });
});

describe("parseDeepLink", () => {
  it("dispatches invite URL to invite target", () => {
    expect(parseDeepLink(`https://forta.chat/invite?ref=${VALID_ADDR}`)).toEqual({
      kind: "invite",
      address: VALID_ADDR,
    });
  });

  it("dispatches join URL to join target", () => {
    const encoded = encodeURIComponent(ROOM_ID);
    expect(parseDeepLink(`https://forta.chat/join?room=${encoded}`)).toEqual({
      kind: "join",
      roomId: ROOM_ID,
    });
  });

  it("returns null for unrelated Bastyon post link", () => {
    expect(parseDeepLink(`https://forta.chat/post?s=${"a".repeat(64)}`)).toBeNull();
  });

  it("returns null for completely foreign URL", () => {
    expect(parseDeepLink("https://example.com/anything")).toBeNull();
  });

  it("keeps a Bastywin pairing link apart from an invite", () => {
    const url = `https://forta.chat/invite?ref=${VALID_ADDR}&bw=1&pair=Ab3_-fGh1jKlMnOpQrStUw`;
    expect(parseDeepLink(url)).toEqual({ kind: "pairing", address: VALID_ADDR, code: "Ab3_-fGh1jKlMnOpQrStUw" });
    expect(parseInviteUrl(url)).toBeNull();
    for (const broken of [url.slice(0, -1), url.replace("bw=1", "bw=2"), url.replace("&bw=1", ""), url.replace(/&pair=.*/, "")]) {
      expect(parseDeepLink(broken), broken).toBeNull();
    }
  });

  it("takes only https and forta: with nothing around the host", () => {
    for (const url of [
      `http://forta.chat/invite?ref=${VALID_ADDR}`, `https://forta.chat:8443/invite?ref=${VALID_ADDR}`,
      `https://user@forta.chat/invite?ref=${VALID_ADDR}`, `https://forta.chat@evil.com/invite?ref=${VALID_ADDR}`,
      `https://forta.chat.evil.com/invite?ref=${VALID_ADDR}`, `ftp://forta.chat/invite?ref=${VALID_ADDR}`,
      `https://forta.chat/invite?ref=${VALID_ADDR}&x=${"a".repeat(1100)}`,
    ]) expect(parseDeepLink(url), url.slice(0, 80)).toBeNull();
  });
});

// Every forta:// link was "Invalid invite link" on phones with an older WebView.
describe.each([["the standard", URL], ["Chromium before 130", OldChromiumUrl]])("with the URL class of %s", (_, engine) => {
  beforeEach(() => { vi.stubGlobal("URL", engine); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
  const INVITE = { kind: "invite", address: VALID_ADDR };
  const JOIN = { kind: "join", roomId: ROOM_ID };

  it.each([
    [`forta://invite?ref=${VALID_ADDR}`, INVITE],
    [`forta://invite/?ref=${VALID_ADDR}`, INVITE],
    [`forta:///invite?ref=${VALID_ADDR}`, INVITE],
    [`FORTA://invite?ref=${VALID_ADDR}`, INVITE],
    [`forta://chat/#/invite?ref=${VALID_ADDR}`, INVITE],
    [`https://forta.chat/invite?ref=${VALID_ADDR}`, INVITE],
    [`forta://invite?ref=${VALID_ADDR}&bw=1&pair=${CODE}`, { kind: "pairing", address: VALID_ADDR, code: CODE }],
    [`https://forta.chat/invite?ref=${VALID_ADDR}&bw=1&pair=${CODE}`, { kind: "pairing", address: VALID_ADDR, code: CODE }],
    [`forta://join?room=${encodeURIComponent(ROOM_ID)}`, JOIN],
    [`forta://room/${ROOM_ID}`, JOIN],
    [`forta://room/${encodeURIComponent(ROOM_ID)}`, JOIN],
    [`forta://room?id=${ROOM_ID}`, JOIN],
  ])("reads %s", (url, target) => {
    expect(parseDeepLink(url)).toEqual(target);
  });

  it.each([
    "forta://", "forta://share", "forta://invite", `forta://post?ref=${VALID_ADDR}`,
    `forta://evil.com/invite?ref=${VALID_ADDR}`, `forta://user@invite?ref=${VALID_ADDR}`, `forta://invite:80?ref=${VALID_ADDR}`,
    `fortax://invite?ref=${VALID_ADDR}`, `other://invite?ref=${VALID_ADDR}`, `https:forta://invite?ref=${VALID_ADDR}`,
  ])("finds nothing in %s", (url) => {
    expect(parseDeepLink(url)).toBeNull();
  });
});
