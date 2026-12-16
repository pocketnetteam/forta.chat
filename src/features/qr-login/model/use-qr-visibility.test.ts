// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import type { PluginListenerHandle } from "@capacitor/core";

let onAppState: (state: { isActive: boolean }) => void;
const remove = vi.fn(async () => {});
const addListener = vi.fn(async (_event: string, handler: typeof onAppState): Promise<PluginListenerHandle> => {
  onAppState = handler;
  return { remove };
});
vi.mock("@capacitor/app", () => ({ App: { addListener } }));
vi.mock("@/shared/lib/platform", () => ({ isNative: true }));
const { useQrVisibility } = await import("./use-qr-visibility");
const handleHide = vi.fn();
const Harness = defineComponent({ setup() { useQrVisibility(handleHide); return () => h("div"); } });
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("sensitive QR visibility", () => {
  it("handles native background and removes both native and document listeners", async () => {
    const wrapper = mount(Harness);
    await Promise.resolve();
    onAppState({ isActive: true });
    expect(handleHide).not.toHaveBeenCalled();
    onAppState({ isActive: false });
    expect(handleHide).toHaveBeenCalledOnce();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(handleHide).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    expect(remove).toHaveBeenCalledOnce();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    expect(handleHide).toHaveBeenCalledTimes(2);
  });

  it("removes a native listener whose registration finishes after unmount", async () => {
    let finish!: (listener: PluginListenerHandle) => void;
    addListener.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const wrapper = mount(Harness);
    wrapper.unmount();
    finish({ remove });
    await Promise.resolve();
    expect(remove).toHaveBeenCalledOnce();
  });
});
