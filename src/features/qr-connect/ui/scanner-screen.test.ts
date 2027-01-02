// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick, reactive, ref } from "vue";
import type { ScannerState } from "../model/use-scanner";

vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const platform = vi.hoisted(() => ({ isNative: true, isAndroid: true }));
vi.mock("@/shared/lib/platform", () => platform);
const openAppSettings = vi.fn(async () => undefined);
vi.mock("@/shared/lib/push/push-data-plugin", () => ({ PushData: { openAppSettings } }));
const call = reactive({ isInCall: false });
vi.mock("@/entities/call", () => ({ useCallStore: () => call }));
const isVisible = ref(true);
vi.mock("../model/use-is-visible", () => ({ useIsVisible: () => isVisible }));
const readPicture = vi.fn<(file: File) => Promise<string | null>>();
vi.mock("../lib/code-reader", () => ({ readPicture }));

const camera = {
  state: ref<ScannerState>("off"), isMirrored: ref(false), hasLight: ref(false), isLightOn: ref(false),
  start: vi.fn(() => { camera.state.value = "on"; }),
  stop: vi.fn(() => { camera.state.value = "off"; }),
  switchLight: vi.fn(),
};
let see: (text: string | null) => void;
vi.mock("../model/use-scanner", () => ({
  useScanner: (_video: unknown, onLook: typeof see) => {
    see = onLook;
    return camera;
  },
}));

const { default: ScannerScreen } = await import("./ScannerScreen.vue");

const open = () => mount(ScannerScreen, { attachTo: document.body });
type Screen = ReturnType<typeof open>;
const button = (screen: Screen, text: string) => screen.findAll("button").find((b) => b.text() === text);
const spoken = (screen: Screen) => screen.get('[role="status"].sr-only').text();
const pick = async (screen: Screen, file: File | null = new File(["x"], "photo.jpg", { type: "image/jpeg" })) => {
  const input = screen.get<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input.element, "files", { value: file ? [file] : [], configurable: true });
  Object.defineProperty(input.element, "value", { value: "", writable: true, configurable: true });
  await input.trigger("change");
};

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  camera.state.value = "off";
  camera.isMirrored.value = camera.hasLight.value = camera.isLightOn.value = false;
  camera.start.mockImplementation(() => { camera.state.value = "on"; });
  call.isInCall = false;
  isVisible.value = true;
});

describe("the scanner", () => {
  it("starts the camera, says so, and hands on every look as it is", () => {
    const screen = open();
    expect(camera.start).toHaveBeenCalledTimes(1);
    see("private:x");
    see(null);
    expect(screen.emitted("look")).toEqual([["private:x"], [null]]);
    expect(screen.html()).not.toContain("private:x");
  });

  it("tells a screen reader what goes on", async () => {
    camera.start.mockImplementation(() => { camera.state.value = "starting"; });
    const screen = open();
    expect(spoken(screen)).toBe("scanner.starting");
    camera.state.value = "on";
    await nextTick();
    expect(spoken(screen)).toBe("scanner.on scanner.hint");
    camera.state.value = "missing";
    await nextTick();
    expect(spoken(screen)).toBe("scanner.missing. scanner.missingHint");
  });

  it("leads to one's own code and closes", async () => {
    const screen = open();
    await button(screen, "qrConnect.myCode")!.trigger("click");
    expect(screen.emitted("myCode")).toHaveLength(1);
    await screen.get('[role="dialog"]').trigger("keydown", { key: "Escape" });
    expect(screen.emitted("back")).toHaveLength(1);
  });

  it("has a light only where the camera has one", async () => {
    const screen = open();
    expect(button(screen, "scanner.light")).toBeUndefined();
    camera.hasLight.value = true;
    await nextTick();
    expect(button(screen, "scanner.light")!.attributes("aria-pressed")).toBe("false");
    await button(screen, "scanner.light")!.trigger("click");
    expect(camera.switchLight).toHaveBeenCalledTimes(1);
    camera.isLightOn.value = true;
    await nextTick();
    expect(button(screen, "scanner.light")!.attributes("aria-pressed")).toBe("true");
    // The others do something once: a screen reader must not call them switches.
    expect(button(screen, "scanner.gallery")!.attributes("aria-pressed")).toBeUndefined();
    expect(button(screen, "qrConnect.myCode")!.attributes("aria-pressed")).toBeUndefined();
  });

  it("shows a webcam like a mirror", async () => {
    const screen = open();
    expect(screen.get("video").classes()).not.toContain("-scale-x-100");
    camera.isMirrored.value = true;
    await nextTick();
    expect(screen.get("video").classes()).toContain("-scale-x-100");
  });
});

describe("the camera is off", () => {
  it("in the background, and comes back with the app", async () => {
    open();
    isVisible.value = false;
    await nextTick();
    expect(camera.stop).toHaveBeenCalledTimes(1);
    isVisible.value = true;
    await nextTick();
    expect(camera.start).toHaveBeenCalledTimes(2);
  });

  it("when the screen opens in the background", () => {
    isVisible.value = false;
    open();
    expect(camera.start).not.toHaveBeenCalled();
  });

  it("during a call, which is said, and pictures still work", async () => {
    const screen = open();
    call.isInCall = true;
    await nextTick();
    expect(camera.stop).toHaveBeenCalledTimes(1);
    expect(screen.text()).toContain("scanner.inCallHint");
    expect(button(screen, "pairing.tryAgain")).toBeUndefined();
    readPicture.mockResolvedValue("a code");
    await pick(screen);
    await flushPromises();
    expect(screen.emitted("picture")).toEqual([["a code"]]);
    expect(camera.start).toHaveBeenCalledTimes(1);
  });
});

describe("without a camera", () => {
  it.each<[ScannerState, string, boolean]>([
    ["blocked", "scanner.blockedInApp", true], ["missing", "scanner.missingHint", true],
    ["busy", "scanner.busyHint", true], ["unsupported", "scanner.unsupportedHint", false],
  ])("%s is explained in plain words, and a picture can be chosen", async (state, text, canRetry) => {
    camera.start.mockImplementationOnce(() => { camera.state.value = state; });
    const screen = open();
    await nextTick();
    expect(screen.text()).toContain(text);
    expect(button(screen, "scanner.gallery")!.attributes("disabled")).toBeUndefined();
    expect(!!button(screen, "pairing.tryAgain")).toBe(canRetry);
    if (!canRetry) return;
    await button(screen, "pairing.tryAgain")!.trigger("click");
    expect(camera.start).toHaveBeenCalledTimes(2);
    expect(screen.text()).not.toContain(text);
  });

  it("the settings of the phone are one tap away after a refusal", async () => {
    camera.start.mockImplementation(() => { camera.state.value = "blocked"; });
    const screen = open();
    await nextTick();
    await button(screen, "scanner.openSettings")!.trigger("click");
    expect(openAppSettings).toHaveBeenCalledTimes(1);
    camera.state.value = "missing";
    await nextTick();
    expect(button(screen, "scanner.openSettings")).toBeUndefined();
  });
});

describe("a picture from the gallery", () => {
  it("is read while the camera rests, and its text handed on", async () => {
    let finish: (text: string | null) => void = () => {};
    readPicture.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const screen = open();
    await pick(screen);
    expect(camera.stop).toHaveBeenCalledTimes(1);
    expect(spoken(screen)).toBe("scanner.reading");
    expect(button(screen, "scanner.gallery")!.attributes("disabled")).toBeDefined();
    finish("private:x");
    await flushPromises();
    expect(screen.emitted("picture")).toEqual([["private:x"]]);
    expect(screen.html()).not.toContain("private:x");
  });

  it.each([
    ["has no code", () => readPicture.mockResolvedValue(null)],
    ["is no picture", () => readPicture.mockRejectedValue(new Error("not a picture"))],
  ])("is refused when it %s, and the camera goes on", async (_name, arrange) => {
    arrange();
    const screen = open();
    await pick(screen);
    await flushPromises();
    expect(screen.get('[role="alert"]').text()).toBe("scanner.noCode");
    expect(screen.emitted("picture")).toBeUndefined();
    expect(camera.start).toHaveBeenCalledTimes(2);

    readPicture.mockResolvedValue("a code");
    await pick(screen);
    expect(screen.find('[role="alert"]').exists()).toBe(false);
  });

  it("can be cancelled", async () => {
    const screen = open();
    await pick(screen, null);
    expect(readPicture).not.toHaveBeenCalled();
    expect(camera.stop).not.toHaveBeenCalled();
  });
});
