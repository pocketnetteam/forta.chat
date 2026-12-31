// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { parseInviteUrl } from "@/shared/lib/parse-invite-url";

const ME = "PABCdefGHIjklMNOpqrSTUvwx12";
const auth = { address: ME, privateKey: "secret-key", userInfo: { name: "Anna from the account" } };
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const getUser = vi.fn<() => { name: string } | undefined>();
vi.mock("@/entities/user", () => ({
  useUserStore: () => ({ getUser }),
  UserAvatar: { props: ["address"], template: "<i data-avatar>{{ address }}</i>" },
}));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const copyToClipboard = vi.fn(async (_: string) => undefined);
vi.mock("@/shared/lib/share-link", () => ({ copyToClipboard }));
const drawCode = vi.fn((_: string) => ({ path: "M0 0h1v1h-1z", size: 33 }));
const picture = new Blob(["png"]);
const drawPicture = vi.fn(async (..._args: unknown[]) => picture);
vi.mock("../lib/draw-code", () => ({ drawCode, drawPicture }));
const canShare = vi.fn(() => true);
const shareCode = vi.fn(async (_picture: Blob, _caption: string) => undefined);
vi.mock("../lib/share-code", () => ({ canShare, shareCode }));

const { default: MyCodeScreen } = await import("./MyCodeScreen.vue");

const open = () => mount(MyCodeScreen, { props: { address: ME }, attachTo: document.body });
type Screen = ReturnType<typeof open>;
const button = (screen: Screen, text: string) => screen.findAll("button").find((b) => b.text() === text);

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  canShare.mockReturnValue(true);
  getUser.mockReturnValue({ name: "Anna" });
});

describe("My QR code", () => {
  it("is the same public invite link that can be copied, and holds nothing else", async () => {
    const screen = open();
    await button(screen, "invite.copyLink")!.trigger("click");
    const [link] = copyToClipboard.mock.calls[0];
    expect(link).toBe(`https://forta.chat/invite?ref=${ME}`);
    expect(parseInviteUrl(link)).toEqual({ address: ME });
    expect(drawCode).toHaveBeenCalledExactlyOnceWith(link);
    expect(screen.html()).not.toContain(auth.privateKey);
  });

  it("shows whose it is, with a name for the picture, and leads to the scanner", async () => {
    const screen = open();
    expect(screen.get("[data-avatar]").text()).toBe(ME);
    expect(screen.text()).toContain("Anna");
    expect(screen.text()).toContain(ME);
    expect(screen.get('svg[role="img"]').attributes("aria-label")).toBe("myCode.label");
    await button(screen, "scanner.title")!.trigger("click");
    expect(screen.emitted("scan")).toHaveLength(1);
  });

  it("leaves four squares of white around the code, which scanners need", () => {
    expect(open().get('svg[role="img"]').attributes("viewBox")).toBe("-4 -4 41 41");
  });

  it("takes the name from the account until the profile is there", () => {
    getUser.mockReturnValue(undefined);
    expect(open().text()).toContain("Anna from the account");
  });

  it("can still be copied as a link when the code cannot be drawn", async () => {
    drawCode.mockImplementationOnce(() => { throw new Error("too long"); });
    const screen = open();
    expect(screen.get('[role="alert"]').text()).toBe("myCode.notDrawn");
    expect(screen.find('svg[role="img"]').exists()).toBe(false);
    expect(button(screen, "myCode.share")).toBeUndefined();
    await button(screen, "invite.copyLink")!.trigger("click");
    expect(copyToClipboard.mock.calls[0][0]).toContain(ME);
  });
});

describe("Share", () => {
  it("sends the picture with the link beside it", async () => {
    const screen = open();
    await button(screen, "myCode.share")!.trigger("click");
    await flushPromises();
    expect(drawPicture).toHaveBeenCalledWith({ path: "M0 0h1v1h-1z", size: 33 }, "Anna", ME);
    expect(shareCode).toHaveBeenCalledExactlyOnceWith(picture, `invite.shareText\nhttps://forta.chat/invite?ref=${ME}`);
    expect(screen.find('[role="alert"]').exists()).toBe(false);
  });

  it("is not there where nothing can be shared", () => {
    canShare.mockReturnValue(false);
    const screen = open();
    expect(button(screen, "myCode.share")).toBeUndefined();
    expect(button(screen, "invite.copyLink")).toBeDefined();
  });

  it("says when it did not work, but not after a cancel", async () => {
    const screen = open();
    for (const cancel of [new DOMException("no", "AbortError"), new Error("Share canceled")]) {
      shareCode.mockRejectedValueOnce(cancel);
      await button(screen, "myCode.share")!.trigger("click");
      await flushPromises();
      expect(screen.find('[role="alert"]').exists()).toBe(false);
    }
    shareCode.mockRejectedValueOnce(new Error("no space left"));
    await button(screen, "myCode.share")!.trigger("click");
    await flushPromises();
    expect(screen.get('[role="alert"]').text()).toBe("myCode.shareFailed");
    expect(button(screen, "myCode.share")!.attributes("disabled")).toBeUndefined();
  });
});
