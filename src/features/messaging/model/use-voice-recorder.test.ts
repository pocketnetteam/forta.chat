// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const interruptVoicePlayback = vi.fn();
vi.mock("./use-audio-playback", () => ({
  interruptVoicePlayback: () => interruptVoicePlayback(),
}));

import { stubRecording } from "./__tests__/recording-test-stubs";
import { useVoiceRecorder } from "./use-voice-recorder";

describe("useVoiceRecorder — getUserMedia constraints", () => {
  let gumSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    gumSpy = vi.fn(async () => ({
      getAudioTracks: () => [{ enabled: true, stop: () => {} }],
      getTracks: () => [{ stop: () => {} }],
    }));
    Object.defineProperty(global.navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: { getUserMedia: gumSpy },
    });
    global.MediaRecorder = vi.fn(() => ({
      addEventListener: vi.fn(),
      start: vi.fn(),
      state: "recording",
      stop: vi.fn(),
    })) as unknown as typeof MediaRecorder;
    (global.MediaRecorder as unknown as { isTypeSupported: () => boolean }).isTypeSupported = vi.fn(() => true);
  });

  it("requests audio with autoGainControl: true", async () => {
    const recorder = useVoiceRecorder();
    await recorder.startRecording();
    expect(gumSpy).toHaveBeenCalled();
    const constraints = gumSpy.mock.calls[0][0] as { audio: { autoGainControl: boolean } };
    expect(constraints.audio.autoGainControl).toBe(true);
  });

  it("requests audio with echoCancellation: true", async () => {
    const recorder = useVoiceRecorder();
    await recorder.startRecording();
    const constraints = gumSpy.mock.calls[0][0] as { audio: { echoCancellation: boolean } };
    expect(constraints.audio.echoCancellation).toBe(true);
  });

  it("requests audio with noiseSuppression: true", async () => {
    const recorder = useVoiceRecorder();
    await recorder.startRecording();
    const constraints = gumSpy.mock.calls[0][0] as { audio: { noiseSuppression: boolean } };
    expect(constraints.audio.noiseSuppression).toBe(true);
  });
});

describe("useVoiceRecorder — voice playback", () => {
  it("interrupts the playing voice before the mic opens", async () => {
    const order: string[] = [];
    interruptVoicePlayback.mockImplementation(() => order.push("interrupt"));
    Object.defineProperty(global.navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          order.push("gum");
          return { getAudioTracks: () => [], getTracks: () => [] };
        }),
      },
    });
    await useVoiceRecorder().startRecording();
    expect(order.slice(0, 2)).toEqual(["interrupt", "gum"]);
  });
});

// Regression: the screen of a phone stood still for 1.5 s after each recording
// longer than 5 s. A live AudioContext waits for the loudspeaker on the main
// thread, and Android answers only once the microphone is closed.
describe("useVoiceRecorder — length of the recording", () => {
  let device: ReturnType<typeof stubRecording>;
  const decode = vi.fn(() => new Promise(() => {}));
  beforeEach(() => {
    decode.mockClear();
    device = stubRecording();
    vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = decode; });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("comes from the clock: neither the loudspeaker nor a decoder is asked", async () => {
    const recorder = useVoiceRecorder();
    await recorder.startRecording();
    expect((await recorder.stopAndSend())?.duration).toBe(5);
    expect(device.openAudioContext).toHaveBeenCalledOnce(); // the moving bars
    // Decoding a long recording may bring the app down, and it is not saved yet.
    expect(decode).not.toHaveBeenCalled();
  });

  it("is that of the recording, not of the time spent in the preview, which is sent once", async () => {
    const recorder = useVoiceRecorder();
    await recorder.startRecording();
    await recorder.stopAndPreview();
    device.pass(60); // the user listens to it
    const [first, second] = await Promise.all([recorder.sendPreview(), recorder.sendPreview()]);
    expect(first?.duration).toBe(5);
    expect(second).toBeNull();
    expect(recorder.state.value).toBe("idle");
    expect(decode).not.toHaveBeenCalled();
  });
});

// Regression: nothing was sent, and nothing was said about it.
describe("useVoiceRecorder — a recording that the device ends (a headset is switched off)", () => {
  let device: ReturnType<typeof stubRecording>;
  let recorder: ReturnType<typeof useVoiceRecorder>;
  beforeEach(async () => {
    vi.useFakeTimers();
    device = stubRecording();
    recorder = useVoiceRecorder();
    await recorder.startRecording();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits in the preview", async () => {
    recorder.lock();
    device.loseMicrophone();
    await vi.advanceTimersByTimeAsync(200);
    expect(recorder.state.value).toBe("preview");
    expect(device.isMicrophoneOn()).toBe(false);
    const voice = await recorder.sendPreview();
    expect(voice?.duration).toBe(5);
    expect(await voice?.file.text()).toBe("recorded");
  });

  it.each([["at the same moment", 0], ["later", 200]])("is sent when the finger is lifted %s", async (_when, ms) => {
    device.loseMicrophone();
    await vi.advanceTimersByTimeAsync(ms);
    const sending = recorder.stopAndSend();
    await vi.advanceTimersByTimeAsync(200);
    expect(await (await sending)?.file.text()).toBe("recorded");
    expect(recorder.state.value).toBe("idle");
    expect(await recorder.sendPreview()).toBeNull();
  });

  it("a recording is sent once, even if its end is reported twice", async () => {
    const sending = Promise.all([recorder.stopAndSend(), recorder.stopAndSend()]);
    await vi.advanceTimersByTimeAsync(200);
    expect((await sending).map(Boolean)).toEqual([true, false]);
  });
});

// Regression: only the last 50 samples (2.5 s) were sent, so a voice ending in
// silence got a waveform of zeros — a row of equal dots.
describe("useVoiceRecorder — sent waveform", () => {
  it("covers the whole recording, not its last 2.5 seconds", async () => {
    vi.useFakeTimers();
    let level = 255;
    class FakeAudioContext {
      createMediaStreamSource() { return { connect: () => {} }; }
      createAnalyser() {
        return { fftSize: 0, frequencyBinCount: 4, getByteFrequencyData: (a: Uint8Array) => a.fill(level) };
      }
      close() {}
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    Object.defineProperty(global.navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getAudioTracks: () => [{ enabled: true, stop: () => {} }],
          getTracks: () => [{ stop: () => {} }],
        })),
      },
    });
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const rec = {
      state: "recording",
      addEventListener: (type: string, fn: (e: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      start: vi.fn(),
      stop: () => {
        if (rec.state === "inactive") return;
        rec.state = "inactive";
        listeners.dataavailable?.forEach((fn) => fn({ data: new Blob(["x"], { type: "audio/webm" }) }));
        listeners.stop?.forEach((fn) => fn({}));
      },
    };
    global.MediaRecorder = vi.fn(function () { return rec; }) as unknown as typeof MediaRecorder;
    (global.MediaRecorder as unknown as { isTypeSupported: () => boolean }).isTypeSupported = vi.fn(() => true);

    try {
      const recorder = useVoiceRecorder();
      await recorder.startRecording();
      vi.advanceTimersByTime(2500); // 50 loud samples
      level = 0;
      vi.advanceTimersByTime(2500); // 50 silent samples

      const sending = recorder.stopAndSend();
      await vi.advanceTimersByTimeAsync(200);
      const result = await sending;

      expect(result!.waveform).toHaveLength(50);
      expect(result!.waveform[0]).toBeGreaterThan(0.9);
      expect(result!.waveform[49]).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
