// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { defineComponent, nextTick, reactive } from "vue";

const qr = reactive({
  isReady: true, isPairingOpen: true, session: { view: { computer: "PComputer" } } as object | null,
  closePairing: vi.fn(() => { qr.isPairingOpen = false; }),
});
vi.mock("../model/qr-connect-store", () => ({ useQrConnectStore: () => qr }));
const setActiveRoom = vi.fn();
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ setActiveRoom }) }));
const call = reactive({ isInCall: false, minimized: false });
vi.mock("@/entities/call", () => ({ useCallStore: () => call }));
const push = vi.fn();
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
let back: () => boolean;
const register = vi.fn((_id: string, _priority: number, handler: () => boolean) => { back = handler; });
vi.mock("@/shared/lib/composables/use-android-back-handler", () => ({ useAndroidBackHandler: register }));
const PairingScreen = defineComponent({ props: ["session"], emits: ["back", "openChat"], template: "<p>pairing</p>" });
vi.mock("./PairingScreen.vue", () => ({ default: PairingScreen }));

const { default: QrConnectHost } = await import("./QrConnectHost.vue");
const isShown = () => document.body.textContent?.includes("pairing") ?? false;

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(qr, { isReady: true, isPairingOpen: true });
  Object.assign(call, { isInCall: false, minimized: false });
});

describe("QrConnectHost", () => {
  it("closes the screen with the Back button, before everything else, and passes it on when nothing is open", () => {
    mount(QrConnectHost);
    expect(register).toHaveBeenCalledWith("qr-connect", 100, expect.any(Function));
    expect(back()).toBe(true);
    expect(qr.closePairing).toHaveBeenCalledTimes(1);
    expect(back()).toBe(false);
  });

  it("opens the chat of the computer", async () => {
    const host = mount(QrConnectHost);
    host.getComponent(PairingScreen).vm.$emit("openChat", "!pair:test");
    await nextTick();
    expect(setActiveRoom).toHaveBeenCalledWith("!pair:test");
    expect(push).toHaveBeenCalledWith({ name: "ChatPage" });
    expect(isShown()).toBe(false);
  });

  it("makes room for a call and comes back when the call is small", async () => {
    mount(QrConnectHost);
    expect(isShown()).toBe(true);
    call.isInCall = true;
    await nextTick();
    expect(isShown()).toBe(false);
    expect(back()).toBe(false);
    call.minimized = true;
    await nextTick();
    expect(isShown()).toBe(true);
  });

  it("shows nothing while the app is locked", async () => {
    mount(QrConnectHost);
    qr.isReady = false;
    await nextTick();
    expect(isShown()).toBe(false);
  });
});
