import { describe, expect, it } from "vitest";
import { OldChromiumUrl } from "./old-chromium-url";

const parts = ({ hostname, host, port, username, pathname, search, hash }: URL) => [hostname, host, port, username, pathname, search, hash];

describe("OldChromiumUrl", () => {
  // The right side is what a WebView 125 answered.
  it.each([
    ["forta://invite?ref=X&bw=1", "//invite", "?ref=X&bw=1", ""],
    ["forta://room/!abc:matrix.pocketnet.app", "//room/!abc:matrix.pocketnet.app", "", ""],
    ["forta://share/", "//share/", "", ""],
    ["forta://a:b@invite:80/x?y=1#z", "//a:b@invite:80/x", "?y=1", "#z"],
    ["forta:///invite?ref=X", "///invite", "?ref=X", ""],
    ["forta:invite?ref=X", "invite", "?ref=X", ""],
    ["FORTA://Invite?ref=X", "//Invite", "?ref=X", ""],
    ["forta://x/#/invite?ref=X", "//x/", "", "#/invite?ref=X"],
  ])("finds no host in %s", (url, pathname, search, hash) => {
    expect(parts(new OldChromiumUrl(url))).toEqual(["", "", "", "", pathname, search, hash]);
    expect(new OldChromiumUrl(url).protocol).toBe("forta:");
  });

  it("reads a web address like the standard", () => {
    const url = "https://user@forta.chat:8443/invite?ref=X#y";
    expect(parts(new OldChromiumUrl(url))).toEqual(parts(new URL(url)));
  });
});
