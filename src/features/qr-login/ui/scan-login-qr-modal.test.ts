// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

let onDecode: (result: { data: string }) => void;
const start = vi.fn(async () => {});
const destroy = vi.fn();
const stopScanner = vi.fn();
const construct = vi.fn();
const scanImage = vi.fn();
const parse = vi.fn(async (payload: string) => {
  if (payload !== "private:fixture-wif") throw new Error("Invalid login QR");
  return "fixture-wif";
});
vi.mock("qr-scanner", () => ({ default: class {
  constructor(_video: HTMLVideoElement, decode: typeof onDecode) { onDecode = decode; construct(); }
  start = start;
  destroy = destroy;
  stop = stopScanner;
  static scanImage = scanImage;
} }));
vi.mock("@/entities/auth/lib/login-qr", () => ({ parseLoginQrPayload: parse }));
vi.mock("@/shared/lib/platform", () => ({ isNative: false }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const { default: ScanLoginQrModal } = await import("./ScanLoginQrModal.vue");
const options = { global: { stubs: { Modal: { template: '<div><slot /><button data-close @click="$emit(\'close\')" /></div>' } } } };
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  start.mockResolvedValue(undefined);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("login QR scanner", () => {
  it("submits a valid credential once and stops the camera", async () => {
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    onDecode({ data: "private:fixture-wif" });
    onDecode({ data: "private:fixture-wif" });
    await flushPromises();
    expect(wrapper.emitted("credential")).toEqual([["fixture-wif"]]);
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("keeps scanning after an unrelated QR and never emits its contents", async () => {
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    onDecode({ data: "https://unrelated.example" });
    await flushPromises();
    expect(wrapper.emitted("credential")).toBeUndefined();
    expect(wrapper.find('[role="alert"]').text()).toBe("qrLogin.invalidCode");
    onDecode({ data: "private:fixture-wif" });
    await flushPromises();
    expect(wrapper.emitted("credential")).toEqual([["fixture-wif"]]);
  });

  it.each(["close", "unmount", "background"])("releases media tracks immediately on %s", async (action) => {
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    const stop = vi.fn();
    Object.defineProperty(wrapper.find("video").element, "srcObject", {
      value: { getTracks: () => [{ stop }] }, writable: true, configurable: true,
    });
    if (action === "close") await wrapper.find("[data-close]").trigger("click");
    if (action === "unmount") wrapper.unmount();
    if (action === "background") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    expect(stop).toHaveBeenCalledOnce();
    if (action === "background") {
      expect(destroy).not.toHaveBeenCalled();
      expect(stopScanner).toHaveBeenCalledOnce();
    } else {
      expect(destroy).toHaveBeenCalledOnce();
    }
  });

  it("reuses the camera instance on resume so old cleanup cannot stop a new stream", async () => {
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    await flushPromises();
    await wrapper.findAll("button").find((button) => button.text() === "qrLogin.startCamera")!.trigger("click");
    await flushPromises();
    expect(start).toHaveBeenCalledTimes(2);
    expect(construct).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    onDecode({ data: "private:fixture-wif" });
    await flushPromises();
    expect(wrapper.emitted("credential")).toEqual([["fixture-wif"]]);
  });

  it("rejects an in-flight decode after backgrounding even if visibility has returned", async () => {
    let finish!: (value: string) => void;
    parse.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    onDecode({ data: "private:fixture-wif" });
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    finish("fixture-wif");
    await flushPromises();
    onDecode({ data: "private:fixture-wif" });
    await flushPromises();
    expect(wrapper.emitted("credential")).toBeUndefined();
  });

  it("waits for a cancelled permission request before starting another camera request", async () => {
    let finish!: () => void;
    start.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const wrapper = mount(ScanLoginQrModal, options);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    await wrapper.findAll("button").find((button) => button.text() === "qrLogin.startCamera")!.trigger("click");
    expect(start).toHaveBeenCalledOnce();
    finish();
    await flushPromises();
    await wrapper.findAll("button").find((button) => button.text() === "qrLogin.startCamera")!.trigger("click");
    await flushPromises();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("does not log in if validation finishes after closing", async () => {
    let finish!: (value: string) => void;
    parse.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    onDecode({ data: "private:fixture-wif" });
    await wrapper.find("[data-close]").trigger("click");
    finish("fixture-wif");
    await flushPromises();
    expect(wrapper.emitted("credential")).toBeUndefined();
  });

  it("offers an image when camera permission is denied and reads it locally", async () => {
    start.mockRejectedValueOnce(new Error("NotAllowedError"));
    scanImage.mockResolvedValueOnce({ data: "private:fixture-wif" });
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe("qrLogin.cameraError");
    const file = new File(["fixture"], "qr.png", { type: "image/png" });
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, "files", { value: [file] });
    await input.trigger("change");
    await flushPromises();
    expect(scanImage).toHaveBeenCalledWith(file, { returnDetailedScanResult: true });
    expect(wrapper.emitted("credential")).toEqual([["fixture-wif"]]);
    expect((input.element as HTMLInputElement).value).toBe("");
  });

  it("reports unreadable images without showing decoder errors", async () => {
    scanImage.mockRejectedValueOnce(new Error("sensitive decoder error"));
    const wrapper = mount(ScanLoginQrModal, options);
    await flushPromises();
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, "files", { value: [new File(["bad"], "bad.png")] });
    await input.trigger("change");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe("qrLogin.imageError");
    expect(wrapper.emitted("credential")).toBeUndefined();
  });
});
