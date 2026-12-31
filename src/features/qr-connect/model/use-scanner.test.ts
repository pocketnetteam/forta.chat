// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, shallowRef, type EffectScope } from "vue";

vi.mock("@/shared/lib/platform", () => ({ isNative: false }));
const read = vi.fn<() => Promise<string | null>>();
const close = vi.fn();
vi.mock("../lib/code-reader", () => ({ createVideoReader: async () => ({ read, close }) }));

const { useScanner } = await import("./use-scanner");

class FakeTrack extends EventTarget {
  isLive = true;
  capabilities: { torch?: boolean } = {};
  settings: MediaTrackSettings = { facingMode: "environment" };
  applyConstraints = vi.fn(async (_constraints: MediaTrackConstraints) => undefined);
  stop() { this.isLive = false; }
  getCapabilities() { return this.capabilities; }
  getSettings() { return this.settings; }
}

let track: FakeTrack;
let opened: FakeTrack[];
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>();
const openCamera = async () => {
  const current = track;
  opened.push(current);
  return { getTracks: () => [current], getVideoTracks: () => [current] } as unknown as MediaStream;
};
const refuse = (name: string) => getUserMedia.mockRejectedValue(new DOMException("no", name));

let scope: EffectScope;
let video: HTMLVideoElement;
const onLook = vi.fn();
const open = () => scope.run(() => useScanner(shallowRef(video), onLook))!;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  track = new FakeTrack();
  opened = [];
  getUserMedia.mockImplementation(openCamera);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  read.mockResolvedValue(null);
  video = document.createElement("video");
  Object.defineProperty(video, "srcObject", { value: null, writable: true });
  video.play = vi.fn(async () => undefined);
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  // Whatever happened in between: nobody leaves with the camera on.
  expect(opened.filter(({ isLive }) => isLive)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the camera", () => {
  it("is the one on the back, without sound, and is not asked for before it is wanted", async () => {
    const scanner = open();
    await pass(1_000);
    expect(getUserMedia).not.toHaveBeenCalled();
    void scanner.start();
    expect(scanner.state.value).toBe("starting");
    await pass(0);
    expect(scanner.state.value).toBe("on");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.calls[0][0]).toMatchObject({ audio: false, video: { facingMode: { ideal: "environment" } } });
  });

  it("looks again and again, and tells what it sees", async () => {
    read.mockResolvedValueOnce(null).mockResolvedValueOnce("code").mockResolvedValue(null);
    void open().start();
    await pass(1_000);
    expect(onLook.mock.calls.slice(0, 3)).toEqual([[null], ["code"], [null]]);
    expect(onLook.mock.calls.length).toBeGreaterThan(5);
    expect(onLook.mock.calls.length).toBeLessThan(10);
  });

  it("goes off at once when it is stopped", async () => {
    const scanner = open();
    void scanner.start();
    await pass(300);
    onLook.mockClear();
    scanner.stop();
    expect(track.isLive).toBe(false);
    expect(video.srcObject).toBeNull();
    expect(scanner.state.value).toBe("off");
    await pass(1_000);
    expect(onLook).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("goes off with the screen", async () => {
    void open().start();
    await pass(300);
    scope.stop();
    expect(track.isLive).toBe(false);
  });

  it("goes off when the permission comes after the screen was left", async () => {
    let allow = () => {};
    getUserMedia.mockImplementation(() => new Promise((resolve) => { allow = () => resolve(openCamera()); }));
    const scanner = open();
    void scanner.start();
    await pass(0);
    scope.stop();
    allow();
    await pass(1_000);
    expect(opened).toHaveLength(1);
    expect(track.isLive).toBe(false);
    expect(scanner.state.value).toBe("off");
    expect(video.srcObject).toBeNull();
  });

  it("does not tell about a look that ends after the stop", async () => {
    read.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve("code"), 500); }));
    const scanner = open();
    void scanner.start();
    await pass(100);
    scanner.stop();
    await pass(1_000);
    expect(onLook).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("runs once, however often it is started", async () => {
    const scanner = open();
    void scanner.start();
    await pass(200);
    track = new FakeTrack();
    void scanner.start();
    await pass(200);
    expect(opened.map(({ isLive }) => isLive)).toEqual([false, true]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("goes on after a picture that cannot be read, and does not fill the log", async () => {
    read.mockRejectedValue(new Error("no picture"));
    void open().start();
    await pass(1_000);
    expect(onLook.mock.calls.length).toBeGreaterThan(5);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe("no camera", () => {
  it.each([
    ["NotAllowedError", "blocked"], ["SecurityError", "blocked"], ["NotFoundError", "missing"], ["OverconstrainedError", "missing"],
    ["NotSupportedError", "unsupported"], ["NotReadableError", "busy"], ["AbortError", "busy"],
  ])("%s means %s, and it can be tried again", async (name, state) => {
    refuse(name);
    const scanner = open();
    void scanner.start();
    await pass(5_000);
    expect(scanner.state.value).toBe(state);
    expect(getUserMedia).toHaveBeenCalledTimes(1); // it does not ask by itself again
    getUserMedia.mockImplementation(openCamera);
    void scanner.start();
    await pass(0);
    expect(scanner.state.value).toBe("on");
  });

  it("where the browser gives none, for example without https", async () => {
    vi.stubGlobal("navigator", {});
    const scanner = open();
    await scanner.start();
    expect(scanner.state.value).toBe("unsupported");
  });

  it("when another app takes it away, and when it does not play", async () => {
    const scanner = open();
    void scanner.start();
    await pass(200);
    track.isLive = false;
    track.dispatchEvent(new Event("ended"));
    expect(scanner.state.value).toBe("busy");

    track = new FakeTrack();
    video.play = vi.fn(async () => { throw new DOMException("no", "AbortError"); });
    void scanner.start();
    await pass(200);
    expect(scanner.state.value).toBe("busy");
    expect(track.isLive).toBe(false);
  });
});

describe("the light and the mirror", () => {
  it("offers the light only where there is one, and goes off with the camera", async () => {
    const scanner = open();
    void scanner.start();
    await pass(300);
    expect(scanner.hasLight.value).toBe(false);
    track.capabilities = { torch: true }; // known a moment later on some phones
    await pass(300);
    expect(scanner.hasLight.value).toBe(true);

    await scanner.switchLight();
    expect(track.applyConstraints).toHaveBeenLastCalledWith({ advanced: [{ torch: true }] });
    expect(scanner.isLightOn.value).toBe(true);
    await scanner.switchLight();
    expect(track.applyConstraints).toHaveBeenLastCalledWith({ advanced: [{ torch: false }] });
    expect(scanner.isLightOn.value).toBe(false);

    track.applyConstraints.mockRejectedValueOnce(new Error("no"));
    await scanner.switchLight();
    expect(scanner.isLightOn.value).toBe(false);

    await scanner.switchLight();
    scanner.stop();
    expect([scanner.hasLight.value, scanner.isLightOn.value]).toEqual([false, false]);
  });

  it.each([
    [{ facingMode: "environment" }, false], [{ facingMode: "user" }, true], [{}, true],
  ])("shows %o mirrored: %s", async (settings, isMirrored) => {
    track.settings = settings;
    const scanner = open();
    void scanner.start();
    await pass(0);
    expect(scanner.isMirrored.value).toBe(isMirrored);
  });
});
