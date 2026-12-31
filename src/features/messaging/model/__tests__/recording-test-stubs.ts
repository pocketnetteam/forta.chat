import { vi } from "vitest";

/** The recording APIs of a browser without a real microphone or camera. Undo with
 *  `vi.unstubAllGlobals()`. */
export function stubRecording() {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] };
  /** Replace the implementation to let it open later. */
  const getUserMedia = vi.fn(async () => stream);

  vi.stubGlobal("navigator", new Proxy(navigator, {
    get: (real, key) => (key === "mediaDevices" ? { getUserMedia } : Reflect.get(real, key)),
  }));
  /** Each one asks the device for its loudspeaker. */
  const openAudioContext = vi.fn();
  vi.stubGlobal("AudioContext", class {
    constructor() { openAudioContext(); }
    createMediaStreamSource() { return { connect: () => {} }; }
    createAnalyser() { return { fftSize: 0, frequencyBinCount: 4, getByteFrequencyData: () => {} }; }
    async close() {}
  });
  let aheadMs = 0;
  /** Puts the clock forward. */
  const pass = (seconds: number) => { aheadMs += seconds * 1000; };
  vi.stubGlobal("performance", new Proxy(performance, {
    get: (real, key) => {
      if (key === "now") return () => real.now() + aheadMs;
      const value = Reflect.get(real, key);
      return typeof value === "function" ? value.bind(real) : value;
    },
  }));
  let endRecording = () => {};
  vi.stubGlobal("MediaRecorder", class extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() {
      super();
      endRecording = () => this.stop();
    }
    state = "inactive";
    mimeType = "video/webm";
    start() {
      this.state = "recording";
      queueMicrotask(() => pass(5)); // so long is every recording
    }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["recorded"], { type: "audio/webm" }) }));
        this.dispatchEvent(new Event("stop"));
      });
    }
  });
  return {
    stream, getUserMedia, openAudioContext, pass,
    isMicrophoneOn: () => getUserMedia.mock.calls.length > 0 && track.stop.mock.calls.length === 0,
    /** The microphone goes away: a recorder then stops by itself. */
    loseMicrophone: () => endRecording(),
  };
}
