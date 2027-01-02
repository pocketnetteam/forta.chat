// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { stubRecording } from "./recording-test-stubs";

vi.mock("../use-audio-playback", () => ({ interruptVoicePlayback: vi.fn() }));
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: vi.fn() }) }));

import { useVideoCircleRecorder } from "../use-video-circle-recorder";
import { useVoiceRecorder } from "../use-voice-recorder";

describe.each([
  ["voice", useVoiceRecorder],
  ["video circle", useVideoCircleRecorder],
])("the microphone of a %s recording", (_kind, useRecorder) => {
  let device: ReturnType<typeof stubRecording>;
  let recorder: ReturnType<typeof useRecorder>;

  beforeEach(() => {
    vi.useFakeTimers();
    for (const level of ["info", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    device = stubRecording();
    recorder = useRecorder();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The device opens only when the returned function is called. */
  const openLater = () => {
    const opened = deferred<typeof device.stream>();
    device.getUserMedia.mockReturnValueOnce(opened.promise);
    return () => opened.resolve(device.stream);
  };

  it("goes off when the chat is left", async () => {
    await recorder.startRecording();
    expect(device.isMicrophoneOn()).toBe(true);
    recorder.dispose();
    expect(device.isMicrophoneOn()).toBe(false);
    expect(recorder.state.value).toBe("idle");
  });

  it("does not stay on when the chat was left while it was opening", async () => {
    const open = openLater();
    const starting = recorder.startRecording();
    recorder.dispose();
    open();
    await starting;
    expect(device.isMicrophoneOn()).toBe(false);
    expect(recorder.state.value).toBe("idle");
  });

  it("does not stay on when the button was let go before it was ready", async () => {
    const open = openLater();
    const starting = recorder.startRecording();
    expect(await recorder.stopAndSend()).toBeNull();
    open();
    await starting;
    expect(device.isMicrophoneOn()).toBe(false);
    expect(recorder.state.value).toBe("idle");
  });

  it("goes on hands-free after a permission dialog, which ends the press", async () => {
    const open = openLater();
    const starting = recorder.startRecording();
    void recorder.stopAndSend();
    await vi.advanceTimersByTimeAsync(3000); // the user reads the dialog
    open();
    await starting;
    expect(device.isMicrophoneOn()).toBe(true);
    expect(recorder.state.value).toBe("locked");
  });

  it("goes on hands-free when the finger slid up before it was ready", async () => {
    const open = openLater();
    const starting = recorder.startRecording();
    recorder.lock();
    open();
    await starting;
    expect(recorder.state.value).toBe("locked");
  });

  it("is on until a recording that was sent is finished, although the chat is left", async () => {
    await recorder.startRecording();
    await vi.advanceTimersByTimeAsync(2000);
    const sending = recorder.stopAndSend();
    recorder.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect((await sending)?.file.size).toBeGreaterThan(0);
    expect(device.isMicrophoneOn()).toBe(false);
  });
});

describe("a video circle that reaches its time limit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("waits for a tap in the preview, or is sent when the finger is lifted", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const device = stubRecording();
    const recorder = useVideoCircleRecorder();
    await recorder.startRecording();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(recorder.state.value).toBe("preview");
    expect(recorder.recordedBlob.value?.size).toBeGreaterThan(0);
    expect(device.isMicrophoneOn()).toBe(false);

    const sent = await recorder.stopAndSend();
    expect(sent?.duration).toBe(60);
    expect(sent?.file.size).toBeGreaterThan(0);
    expect(recorder.state.value).toBe("idle");
  });
});
