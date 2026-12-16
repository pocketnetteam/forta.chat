// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";

const auth = reactive({ isLoggingIn: false, login: vi.fn(), addAccount: vi.fn() });
const push = vi.fn();
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
vi.mock("@/shared/lib/platform", () => ({ isNative: false, isAndroid: false }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }) }));
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
// Test entry points separately from camera/decoder behavior, covered in the scanner suite.
vi.mock("@/features/qr-login", () => ({
  ScanLoginQrModal: { name: "ScanLoginQrModal", template: "<div />", emits: ["credential", "close"] },
}));
const { default: LoginForm } = await import("@/features/auth/ui/login-form/LoginForm.vue");
const { default: AddAccountModal } = await import("@/features/account-switcher/ui/AddAccountModal.vue");
const options = { global: { stubs: {
  Modal: { props: ["show"], template: '<div v-if="show"><slot /></div>' },
  PrivateKeyInput: { props: ["error"], template: '<div data-error>{{ error }}</div>' },
  RouterLink: true,
} } };
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  auth.isLoggingIn = false;
  auth.login.mockResolvedValue({ error: null });
  auth.addAccount.mockResolvedValue({ error: null });
});

function qrButton(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll("button").find((button) => button.text() === "qrLogin.signIn")!;
}

describe("QR authentication entry points", () => {
  it("hides the add-account form while QR sign-in is pending and restores it on failure", async () => {
    let finish!: (value: { error: string }) => void;
    auth.addAccount.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const wrapper = mount(AddAccountModal, {
      ...options,
      props: { show: true },
      global: { ...options.global, stubs: { ...options.global.stubs, teleport: true } },
    });
    await qrButton(wrapper).trigger("click");
    const scanner = wrapper.findComponent({ name: "ScanLoginQrModal" });
    scanner.vm.$emit("credential", "fixture-wif");
    scanner.vm.$emit("close");
    await flushPromises();
    expect(wrapper.find("textarea").exists()).toBe(false);
    expect(wrapper.find('[role="status"]').exists()).toBe(true);
    finish({ error: "login-failed" });
    await flushPromises();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("login-failed");
  });
  it("logs in through the current auth store and navigates to chats", async () => {
    const wrapper = mount(LoginForm, options);
    await qrButton(wrapper).trigger("click");
    const scanner = wrapper.findComponent({ name: "ScanLoginQrModal" });
    scanner.vm.$emit("credential", "fixture-wif");
    scanner.vm.$emit("close");
    await flushPromises();
    expect(auth.login).toHaveBeenCalledExactlyOnceWith("fixture-wif");
    expect(push).toHaveBeenCalledWith({ name: "ChatPage" });
    expect(wrapper.findComponent({ name: "ScanLoginQrModal" }).exists()).toBe(false);
  });

  it("keeps the existing login error handling and disables QR during login", async () => {
    auth.login.mockResolvedValueOnce({ error: "login-failed" });
    const wrapper = mount(LoginForm, options);
    await qrButton(wrapper).trigger("click");
    wrapper.findComponent({ name: "ScanLoginQrModal" }).vm.$emit("credential", "fixture-wif");
    await flushPromises();
    expect(wrapper.find("[data-error]").text()).toBe("login-failed");
    expect(push).not.toHaveBeenCalled();
    auth.isLoggingIn = true;
    await flushPromises();
    expect(qrButton(wrapper).attributes("disabled")).toBeDefined();
  });

  it("adds an account through the current duplicate/limit/switch logic", async () => {
    const wrapper = mount(AddAccountModal, { ...options, props: { show: true } });
    await qrButton(wrapper).trigger("click");
    const scanner = wrapper.findComponent({ name: "ScanLoginQrModal" });
    scanner.vm.$emit("credential", "fixture-wif");
    scanner.vm.$emit("close");
    await flushPromises();
    expect(auth.addAccount).toHaveBeenCalledExactlyOnceWith("fixture-wif");
    expect(auth.login).not.toHaveBeenCalled();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it.each(["Account already added", "Maximum 5 accounts allowed"])("keeps add-account errors: %s", async (error) => {
    auth.addAccount.mockResolvedValueOnce({ error });
    const wrapper = mount(AddAccountModal, { ...options, props: { show: true } });
    await qrButton(wrapper).trigger("click");
    const scanner = wrapper.findComponent({ name: "ScanLoginQrModal" });
    scanner.vm.$emit("credential", "fixture-wif");
    scanner.vm.$emit("close");
    await flushPromises();
    expect(wrapper.text()).toContain(error);
    expect(wrapper.emitted("close")).toBeUndefined();
  });

  it("cancels scanning without logging in and removes the scanner on parent close", async () => {
    const wrapper = mount(AddAccountModal, { ...options, props: { show: true } });
    await qrButton(wrapper).trigger("click");
    wrapper.findComponent({ name: "ScanLoginQrModal" }).vm.$emit("close");
    await flushPromises();
    expect(auth.addAccount).not.toHaveBeenCalled();
    expect(wrapper.find("textarea").exists()).toBe(true);
    await qrButton(wrapper).trigger("click");
    await wrapper.setProps({ show: false });
    expect(wrapper.findComponent({ name: "ScanLoginQrModal" }).exists()).toBe(false);
  });
});
