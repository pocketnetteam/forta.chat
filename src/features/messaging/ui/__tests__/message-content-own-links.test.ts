// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const platform = { isNative: false };
vi.mock("@capacitor/core", async (original) => ({
  ...(await original<typeof import("@capacitor/core")>()),
  Capacitor: { isNativePlatform: () => platform.isNative, getPlatform: () => (platform.isNative ? "android" : "web") },
}));
const openInBrowser = vi.fn(async (_: { url: string }) => undefined);
vi.mock("@capacitor/browser", () => ({ Browser: { open: openInBrowser } }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ getLocalAlias: () => null }) }));
vi.mock("@/features/post-player", () => ({ PostCard: { template: "<div />" } }));
vi.mock("@/features/collection-preview", () => ({ CollectionCard: { template: "<div />" } }));
vi.mock("@/features/bastyon-link-preview", () => ({
  ProfileLinkCard: { template: "<div />" },
  RoomLinkCard: { template: "<div />" },
  TransactionLinkCard: { template: "<div />" },
}));
const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));

import MessageContent from "../MessageContent.vue";

const PERSON = "https://forta.chat/invite?ref=PQ8AiCHJaTZAThr2TnpkQYDyVd1Hidq4PM";
const PAIRING = `${PERSON}&bw=1&pair=Ab3_-fGh1jKlMnOpQrStUw`;
const FOREIGN = "https://example.com/menu";

const inApp = vi.fn();
const listener = (event: Event) => inApp((event as CustomEvent).detail);
const openWindow = vi.fn();

/** Taps the link in the text, and the preview card below it. */
const tapBoth = async (url: string) => {
  const wrapper = mount(MessageContent, { props: { text: `Look: ${url}`, linkPreview: { url, title: "Preview" } } });
  await wrapper.get("a").trigger("click");
  await wrapper.get(".cursor-pointer").trigger("click");
  await flushPromises();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("open", openWindow);
  window.addEventListener("forta:open-link", listener);
});
afterEach(() => {
  window.removeEventListener("forta:open-link", listener);
  vi.unstubAllGlobals();
});

describe.each([true, false])("a link in a message, in the app: %s", (isNative) => {
  beforeEach(() => { platform.isNative = isNative; });

  it("to a person opens their card here, not a browser", async () => {
    await tapBoth(PERSON);
    expect(inApp.mock.calls).toEqual([[PERSON], [PERSON]]);
    expect(openWindow).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("with a pairing code starts nothing and reaches no browser", async () => {
    await tapBoth(PAIRING);
    expect(toast).toHaveBeenCalledTimes(2);
    expect(inApp).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("to somebody else's site leaves the app as before", async () => {
    await tapBoth(FOREIGN);
    expect(inApp).not.toHaveBeenCalled();
    expect(openInBrowser.mock.calls.length + openWindow.mock.calls.length).toBe(2);
    expect(openInBrowser).toHaveBeenCalledTimes(isNative ? 1 : 0);
  });
});
