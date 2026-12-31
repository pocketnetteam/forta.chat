// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { classifyScan } from "../lib/classify-scan";
import type { Note } from "../model/qr-connect-store";

vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const openExternalUrl = vi.fn();
vi.mock("@/shared/lib/open-external-url", () => ({ openExternalUrl }));
const copyToClipboard = vi.fn(async (_: string) => undefined);
vi.mock("@/shared/lib/share-link", () => ({ copyToClipboard }));

const { default: NoteScreen } = await import("./NoteScreen.vue");

const open = (note: Note) => mount(NoteScreen, { props: { note }, attachTo: document.body });
type Screen = ReturnType<typeof open>;
const button = (screen: Screen, text: string) => screen.findAll("button").find((b) => b.text() === text);

enableAutoUnmount(afterEach);
beforeEach(() => { vi.clearAllMocks(); });

describe("a code there is nothing to open for", () => {
  it.each([
    [{ kind: "self" }, "qrNote.self"],
    [{ kind: "secret" }, "qrNote.secret"],
    [{ kind: "damaged" }, "qrNote.damaged"],
    [{ kind: "link", url: "https://example.com/", host: "example.com" }, "qrNote.link"],
    [{ kind: "text", text: "hello" }, "qrNote.text"],
  ] as const)("is explained, and leads back to the scanner: %o", async (note, title) => {
    const screen = open(note);
    expect(screen.get("h2").text()).toBe(title);
    expect(screen.text()).toContain(`${title}Hint`);
    await button(screen, "qrNote.scanAgain")!.trigger("click");
    expect(screen.emitted("scan")).toHaveLength(1);
  });

  it("offers one's own code to whoever scanned it", async () => {
    const screen = open({ kind: "self" });
    await button(screen, "qrConnect.myCode")!.trigger("click");
    expect(screen.emitted("myCode")).toHaveLength(1);
  });

  it("neither shows a key nor offers to copy or open it", () => {
    const key = "5J3mBbAH58CpQ3Y5RNJpUKPE62SQ5tfcvU2JpbnkeyhfsYB1Jcn";
    const screen = open(classifyScan(`private:${key}`) as Note);
    expect(screen.html()).not.toContain(key);
    expect(screen.findAll("button").map((b) => b.text())).toEqual(["", "qrNote.scanAgain"]); // the cross has no text
  });
});

describe("somebody else's link", () => {
  const note = { kind: "link", url: "https://xn--frta-55d.chat/invite?ref=P1", host: "xn--frta-55d.chat" } as const;

  it("is shown with its real host and opened only by a tap", async () => {
    const screen = open(note);
    await flushPromises();
    expect(screen.text()).toContain(note.host);
    expect(screen.text()).toContain(note.url);
    expect(screen.find("a").exists()).toBe(false);
    expect(openExternalUrl).not.toHaveBeenCalled();
    await button(screen, "qrNote.openInBrowser")!.trigger("click");
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(note.url);
  });

  it("can be copied, and the button says how that went", async () => {
    const screen = open(note);
    await button(screen, "qrNote.copy")!.trigger("click");
    await flushPromises();
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(note.url);
    expect(button(screen, "invite.copied")).toBeDefined();
    expect(screen.findAll('[role="status"]').some((s) => s.text() === "invite.copied")).toBe(true);
    copyToClipboard.mockRejectedValueOnce(new Error("no"));
    await button(screen, "invite.copied")!.trigger("click");
    await flushPromises();
    expect(button(screen, "qrConnect.copyFailed")).toBeDefined();
  });
});

describe("a text", () => {
  it("is shown as text, whatever is in it", () => {
    const text = "<img src=x onerror=alert(1)>\njavascript:alert(1)";
    const screen = open({ kind: "text", text });
    expect(screen.find("img").exists()).toBe(false);
    expect(screen.get(".select-text").element.textContent).toBe(text);
    expect(button(screen, "qrNote.openInBrowser")).toBeUndefined();
  });
});
