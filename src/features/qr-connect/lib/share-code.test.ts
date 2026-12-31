import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ isNative: false }));
vi.mock("@/shared/lib/platform", () => platform);
const writeShareFiles = vi.fn(async (_files: unknown[]) => ["content://cache/forta-chat-qr.png"]);
vi.mock("@/shared/lib/share-files", () => ({ writeShareFiles }));
const nativeShare = vi.fn(async (_options: unknown) => undefined);
vi.mock("@capacitor/share", () => ({ Share: { share: nativeShare } }));

const { canShare, shareCode } = await import("./share-code");

const picture = new Blob(["png"], { type: "image/png" });
const CAPTION = "Write to me\nhttps://forta.chat/invite?ref=P1";
const webShare = vi.fn<(data: ShareData) => Promise<void>>();

beforeEach(() => {
  vi.clearAllMocks();
  platform.isNative = false;
  webShare.mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("shareCode", () => {
  it("hands the picture and the link to the share sheet of the phone", async () => {
    platform.isNative = true;
    vi.stubGlobal("navigator", {});
    expect(canShare()).toBe(true);
    await shareCode(picture, CAPTION);
    expect(writeShareFiles).toHaveBeenCalledWith([{ blob: picture, name: "forta-chat-qr.png", mimeType: "image/png" }]);
    expect(nativeShare).toHaveBeenCalledExactlyOnceWith({ text: CAPTION, files: ["content://cache/forta-chat-qr.png"] });
  });

  it("does the same in a browser that shares files", async () => {
    vi.stubGlobal("navigator", { share: webShare, canShare: () => true });
    expect(canShare()).toBe(true);
    await shareCode(picture, CAPTION);
    const { text, files } = webShare.mock.calls[0][0];
    expect(text).toBe(CAPTION);
    expect(files!.map(({ name, type }) => [name, type])).toEqual([["forta-chat-qr.png", "image/png"]]);
  });

  it.each([["says it cannot", { canShare: () => false }], ["does not know", {}]])(
    "shares only the link where the browser %s share files", async (_name, more) => {
      vi.stubGlobal("navigator", { share: webShare, ...more });
      await shareCode(picture, CAPTION);
      expect(webShare).toHaveBeenCalledExactlyOnceWith({ text: CAPTION });
    });

  it("lets the caller know of a cancel", async () => {
    webShare.mockRejectedValue(new DOMException("no", "AbortError"));
    vi.stubGlobal("navigator", { share: webShare });
    await expect(shareCode(picture, CAPTION)).rejects.toThrow();
  });

  it("is not offered where there is nothing to share with", () => {
    vi.stubGlobal("navigator", {});
    expect(canShare()).toBe(false);
  });
});
