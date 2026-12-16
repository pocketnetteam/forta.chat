// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";

const auth = reactive({ address: "test-account", privateKey: "fixture-key" });
const toCanvas = vi.fn(async (canvas: HTMLCanvasElement) => { canvas.width = 280; canvas.height = 280; });
vi.mock("qrcode", () => ({ toCanvas }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
vi.mock("@/entities/auth/lib/login-qr", () => ({ createLoginQrPayload: () => "private:fixture-wif" }));
vi.mock("@/shared/lib/platform", () => ({ isNative: false }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const { default: AccountLoginQrModal } = await import("./AccountLoginQrModal.vue");
const options = { global: { stubs: { Modal: { template: '<div><slot /><button data-close @click="$emit(\'close\')" /></div>' } } } };
enableAutoUnmount(afterEach);
beforeEach(() => {
  auth.address = "test-account";
  auth.privateKey = "fixture-key";
  toCanvas.mockClear();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("account QR disclosure", () => {
  it("renders locally with a security warning and a white quiet zone", async () => {
    const wrapper = mount(AccountLoginQrModal, options);
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe("qrLogin.warning");
    expect(toCanvas).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), "private:fixture-wif", expect.objectContaining({
      margin: 4, color: { dark: "#000000", light: "#ffffff" },
    }));
    expect(wrapper.text()).not.toContain("fixture-wif");
    expect(wrapper.find("canvas").element.width).toBe(280);
  });

  it.each(["close", "background", "account-change", "logout", "unmount"])("erases pixels on %s", async (action) => {
    const wrapper = mount(AccountLoginQrModal, options);
    await flushPromises();
    const canvas = wrapper.find("canvas").element;
    if (action === "close") await wrapper.find("[data-close]").trigger("click");
    if (action === "background") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (action === "account-change") auth.address = "another-account";
    if (action === "logout") auth.privateKey = "";
    if (action === "unmount") wrapper.unmount();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    if (action !== "unmount") expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("shows a generic generation error without leaking the key", async () => {
    toCanvas.mockRejectedValueOnce(new Error("private:fixture-wif"));
    const wrapper = mount(AccountLoginQrModal, options);
    await flushPromises();
    expect(wrapper.text()).toContain("qrLogin.generateError");
    expect(wrapper.text()).not.toContain("fixture-wif");
    expect(wrapper.find("canvas").element.width).toBe(0);
  });
});
