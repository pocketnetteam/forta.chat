// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, nextTick, reactive } from "vue";
import type { QrView } from "../model/qr-connect-store";

const ME = "PMyAddress123456789012345678901234";
const auth = reactive({ address: ME as string | null });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const qr = reactive({
  isReady: true,
  view: null as QrView | null,
  session: { view: { computer: "PComputer" } } as object | null,
  show: vi.fn(),
  back: vi.fn(() => { qr.view = null; }),
  close: vi.fn(() => { qr.view = null; }),
  openText: vi.fn(),
  look: vi.fn(),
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

const screens = vi.hoisted(() => ({}) as Record<string, object>);
/** `__esModule`, or Vue takes the whole module for the component when it is loaded late. */
const screen = (name: string, props: string[], emits: string[]) => {
  screens[name] = defineComponent({ name, props, emits, template: `<p>${name}</p>` });
  return { __esModule: true, default: screens[name] };
};
vi.mock("./MyCodeScreen.vue", () => screen("myCode", ["address"], ["back", "scan"]));
vi.mock("./ScannerScreen.vue", () => screen("scanner", [], ["back", "myCode", "look", "picture"]));
vi.mock("./PersonScreen.vue", () => screen("person", ["address"], ["back", "openChat"]));
vi.mock("./NoteScreen.vue", () => screen("note", ["note"], ["back", "scan", "myCode"]));
vi.mock("./PairingScreen.vue", () => screen("pairing", ["session"], ["back", "scan", "openChat"]));

const { default: QrConnectHost } = await import("./QrConnectHost.vue");
const shown = () => document.body.textContent?.trim() ?? "";
let host: VueWrapper;
const open = async (view: QrView) => {
  qr.view = view;
  host = mount(QrConnectHost);
  await flushPromises();
  return host.getComponent(screens[view.name]);
};

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  auth.address = ME;
  Object.assign(qr, { isReady: true, view: null });
  Object.assign(call, { isInCall: false, minimized: false });
});

describe("QrConnectHost", () => {
  it.each<[QrView, object]>([
    [{ name: "myCode" }, { address: ME }],
    [{ name: "scanner" }, {}],
    [{ name: "person", address: "PAnna" }, { address: "PAnna" }],
    [{ name: "note", note: { kind: "secret" } }, { note: { kind: "secret" } }],
    [{ name: "pairing" }, { session: qr.session }],
  ])("shows %o, and nothing else, until Back", async (view, props) => {
    const component = await open(view);
    expect(shown()).toBe(view.name);
    expect(component.props()).toEqual(props);
    component.vm.$emit("back");
    expect(qr.back).toHaveBeenCalledTimes(1);
  });

  it("closes a screen with the Back button of the phone, before everything else, and passes it on when none is open", async () => {
    await open({ name: "scanner" });
    expect(register).toHaveBeenCalledWith("qr-connect", 100, expect.any(Function));
    expect(back()).toBe(true);
    expect(qr.back).toHaveBeenCalledTimes(1);
    expect(back()).toBe(false);
  });

  it("leads from one screen to another", async () => {
    (await open({ name: "myCode" })).vm.$emit("scan");
    expect(qr.show).toHaveBeenLastCalledWith({ name: "scanner" });
    host.unmount();
    (await open({ name: "scanner" })).vm.$emit("myCode");
    expect(qr.show).toHaveBeenLastCalledWith({ name: "myCode" });
    host.unmount();
    (await open({ name: "pairing" })).vm.$emit("scan");
    expect(qr.show).toHaveBeenLastCalledWith({ name: "scanner" });
  });

  it("passes on what the scanner reads as it is", async () => {
    const scanner = await open({ name: "scanner" });
    scanner.vm.$emit("look", null);
    scanner.vm.$emit("look", "private:x");
    expect(qr.look.mock.calls).toEqual([[null], ["private:x"]]);
    scanner.vm.$emit("picture", "a text");
    expect(qr.openText).toHaveBeenCalledExactlyOnceWith("a text");
  });

  it.each<QrView>([{ name: "person", address: "PAnna" }, { name: "pairing" }])("opens the chat from %o", async (view) => {
    (await open(view)).vm.$emit("openChat", "!chat:test");
    await nextTick();
    expect(setActiveRoom).toHaveBeenCalledWith("!chat:test");
    expect(push).toHaveBeenCalledWith({ name: "ChatPage" });
    expect(shown()).toBe("");
  });

  it("makes room for a call and comes back when the call is small", async () => {
    await open({ name: "person", address: "PAnna" });
    call.isInCall = true;
    await nextTick();
    expect(shown()).toBe("");
    expect(back()).toBe(false);
    call.minimized = true;
    await nextTick();
    expect(shown()).toBe("person");
  });

  it("shows nothing while the app is locked", async () => {
    await open({ name: "person", address: "PAnna" });
    qr.isReady = false;
    await nextTick();
    expect(shown()).toBe("");
    expect(back()).toBe(false);
  });
});
