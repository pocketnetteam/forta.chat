// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));

import { buildInviteUrl, buildJoinUrl } from "./invite-link";
import { openOwnLink } from "./open-link-request";

const PERSON = "PQ8AiCHJaTZAThr2TnpkQYDyVd1Hidq4PM";
const PAIRING = `${buildInviteUrl(PERSON)}&bw=1&pair=Ab3_-fGh1jKlMnOpQrStUw`;
const onOpen = vi.fn();
const listener = (event: Event) => onOpen((event as CustomEvent).detail);

beforeEach(() => {
  vi.clearAllMocks();
  window.addEventListener("forta:open-link", listener);
});
afterEach(() => { window.removeEventListener("forta:open-link", listener); });

describe("a link that was tapped in a chat", () => {
  it.each([buildInviteUrl(PERSON), buildJoinUrl("!chess:matrix.test"), `forta://invite?ref=${PERSON}`])("opens in the app when it is ours: %s", (href) => {
    expect(openOwnLink(href)).toBe(true);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(href);
  });

  it.each([
    "https://example.com/", `https://forta.chat.evil.example/invite?ref=${PERSON}`, `http://forta.chat/invite?ref=${PERSON}`,
    "https://forta.chat/", "https://forta.chat/invite?ref=x", "not a link",
  ])("is left to the browser otherwise: %s", (href) => {
    expect(openOwnLink(href)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("never starts a pairing: that code belongs to somebody else's computer", () => {
    expect(openOwnLink(PAIRING)).toBe(true); // nor does a browser get it
    expect(onOpen).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledExactlyOnceWith("pairing.scanInApp", "info", expect.any(Number));
  });
});
