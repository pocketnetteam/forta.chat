// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { nextTick, reactive } from "vue";

const auth = reactive({ address: "PABCdefGHIjklMNOpqrSTUvwx12" as string | null });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const show = vi.fn();
vi.mock("../model/qr-connect-store", () => ({ useQrConnectStore: () => ({ show }) }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const { default: QrCodeButton } = await import("./QrCodeButton.vue");
const { default: ShareProfileQrButton } = await import("@/features/user-profile/ui/ShareProfileQrButton.vue");

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  auth.address = "PABCdefGHIjklMNOpqrSTUvwx12";
});

describe.each([["in a page header", QrCodeButton], ["in the profile", ShareProfileQrButton]])("the QR code button %s", (_where, component) => {
  it("opens My QR code with one tap", async () => {
    const button = mount(component).get("button");
    expect(button.text() || button.attributes("aria-label")).toBeTruthy();
    await button.trigger("click");
    expect(show).toHaveBeenCalledExactlyOnceWith({ name: "myCode" });
  });

  it("is not there without an account", async () => {
    const wrapper = mount(component);
    auth.address = null;
    await nextTick();
    expect(wrapper.find("button").exists()).toBe(false);
  });
});
