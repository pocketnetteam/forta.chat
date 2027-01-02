import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EncodeRequest, EncodeResponse } from "./voice-format";
import { voiceToMp3 } from "./voice-to-mp3";

const lame = readFileSync(new URL("./lame/lame-3.100.wasm", import.meta.url));

/** Runs the worker's own code, one instance per Worker, in this process. */
class TestWorker {
  static all: TestWorker[] = [];
  onmessage: ((e: { data: EncodeResponse }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  isTerminated = false;
  requests: EncodeRequest[] = [];
  private scope = {
    onmessage: null as ((e: { data: EncodeRequest }) => void) | null,
    postMessage: (data: EncodeResponse) => { if (!this.isTerminated) this.onmessage?.({ data }); },
  };
  private loaded: Promise<unknown> | null = null;

  constructor() { TestWorker.all.push(this); }

  postMessage(data: EncodeRequest) {
    this.requests.push(data);
    if (!this.loaded) {
      vi.resetModules();
      vi.stubGlobal("self", this.scope);
      this.loaded = import("./voice-mp3.worker");
    }
    void this.loaded.then(() => this.scope.onmessage?.({ data }));
  }

  terminate() { this.isTerminated = true; }
}

const RATE = 24_000;
/** A tone per channel, 0 Hz = silence. */
function decodesTo(seconds: number, ...tones: number[]) {
  const channels = tones.map(hz => Float32Array.from(
    { length: Math.round(seconds * RATE) }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / RATE),
  ));
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() {
      return {
        length: channels[0].length, duration: channels[0].length / RATE, numberOfChannels: channels.length,
        copyFromChannel: (to: Float32Array, channel: number, from: number) =>
          to.set(channels[channel].subarray(from, from + to.length)),
      };
    }
  });
}

/** The header of every frame, one after the other, from the first byte to the last. */
async function frames(mp3: Blob) {
  const bytes = new Uint8Array(await mp3.arrayBuffer());
  const headers = new Set<string>();
  let count = 0;
  for (let at = 0; at < bytes.length; count++) {
    const [sync, layer, rates, mode] = bytes.subarray(at, at + 4);
    if (sync !== 0xff || layer !== 0xf3) throw new Error(`no MPEG-2 layer III frame at ${at}`);
    headers.add(`${["", 8, 16, 24, 32, 40, 48, 56, 64][rates >> 4]} kbit/s, ${[22050, 24000, 16000][(rates >> 2) & 3]} Hz, ${mode >> 6 === 3 ? "mono" : "stereo"}`);
    at += 144; // 48 kbit/s at 24 kHz
    if (at > bytes.length) throw new Error("the last frame is cut");
  }
  return { headers: [...headers], seconds: count * 576 / RATE };
}

const recording = new Blob(["recorded"], { type: "audio/webm;codecs=opus" });
const never = new AbortController().signal;
const fetchInPage = vi.fn(async (_url: string) => new Response(lame));

describe("voiceToMp3", () => {
  beforeEach(() => {
    TestWorker.all = [];
    vi.stubGlobal("Worker", TestWorker);
    fetchInPage.mockClear();
    vi.stubGlobal("fetch", fetchInPage);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([1, 65.3])("makes a plain mono MP3 of %d s that is complete and as long as the recording", async (seconds) => {
    decodesTo(seconds, 440);
    const voice = await voiceToMp3(recording, 60_000, never);
    expect(voice.mp3.type).toBe("audio/mpeg");
    expect(voice.seconds).toBe(seconds);
    const { headers, seconds: played } = await frames(voice.mp3);
    expect(headers).toEqual(["48 kbit/s, 24000 Hz, mono"]);
    expect(played - seconds).toBeGreaterThan(0);
    expect(played - seconds).toBeLessThan(0.1);
    expect(TestWorker.all.map(worker => worker.isTerminated)).toEqual([true]);
  });

  it("hands over the encoder, then the sound in pieces, so that the encoder can be stopped", async () => {
    decodesTo(25, 440);
    await voiceToMp3(recording, 60_000, never);
    const [first, ...pieces] = TestWorker.all[0].requests;
    expect(first).toEqual({ lame: expect.any(ArrayBuffer) });
    expect(pieces.map(piece => "pcm" in piece && piece.pcm && piece.pcm.length / RATE)).toEqual([10, 10, 5, null]);
  });

  it("does not let the worker load anything: the page does", async () => {
    decodesTo(1, 440);
    await voiceToMp3(recording, 60_000, never);
    expect(fetchInPage.mock.calls).toEqual([[expect.stringContaining("lame-3.100.wasm")]]);

    fetchInPage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("Failed to fetch");
    expect(TestWorker.all).toHaveLength(1);

    // After an update of the web version, the old file may be gone.
    fetchInPage.mockResolvedValueOnce(new Response("<!doctype html>"));
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("WebAssembly");
    expect(TestWorker.all.map(worker => worker.isTerminated)).toEqual([true, true]);
  });

  it("keeps a voice that is only on the second channel of a stereo microphone", async () => {
    decodesTo(1, 0, 440);
    await voiceToMp3(recording, 60_000, never);
    const [, sound] = TestWorker.all[0].requests as { pcm: Float32Array }[];
    expect(Math.max(...sound.pcm)).toBeCloseTo(0.25);
  });

  it("does not wait for a worker that never answers", async () => {
    decodesTo(1, 440);
    vi.spyOn(TestWorker.prototype, "postMessage").mockImplementation(() => {});
    vi.useFakeTimers();
    const conversion = expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("MP3 worker timed out");
    await vi.advanceTimersByTimeAsync(10_000);
    await conversion;
    expect(TestWorker.all[0].isTerminated).toBe(true);
    vi.restoreAllMocks();
  });

  it("reports a worker that cannot be loaded, and an encoder that fails", async () => {
    decodesTo(1, 440);
    const post = vi.spyOn(TestWorker.prototype, "postMessage");
    post.mockImplementationOnce(function (this: TestWorker) { this.onerror?.({ message: "" }); });
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("MP3 worker: not loaded");
    post.mockImplementationOnce(function (this: TestWorker) { this.onmessage?.({ data: { error: "LAME failed with -1" } }); });
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("LAME failed with -1");
    expect(TestWorker.all.every(worker => worker.isTerminated)).toBe(true);
    vi.restoreAllMocks();
  });

  it("stops at once when the message is cancelled, and when the time is up", async () => {
    decodesTo(1, 440);
    vi.spyOn(TestWorker.prototype, "postMessage").mockImplementation(() => {});
    const cancel = new AbortController();
    const cancelled = voiceToMp3(recording, 60_000, cancel.signal);
    await vi.waitFor(() => expect(TestWorker.all).toHaveLength(1));
    cancel.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect(voiceToMp3(recording, 50, never)).rejects.toThrow("Voice conversion timed out after 50ms");
    expect(TestWorker.all.map(worker => worker.isTerminated)).toEqual([true, true]);
    vi.restoreAllMocks();
  });

  it("does not pass off a file as the voice when nothing was decoded, or not all of it encoded", async () => {
    decodesTo(0, 440);
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("bytes of MP3 for 0 s");
    // Only the end of the encoding comes back.
    decodesTo(2, 440);
    const real = TestWorker.prototype.postMessage;
    vi.spyOn(TestWorker.prototype, "postMessage").mockImplementation(function (this: TestWorker, data) {
      if ("pcm" in data && data.pcm) this.onmessage?.({ data: { mp3: new Uint8Array() } });
      else real.call(this, data);
    });
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("bytes of MP3 for 2 s");
    vi.restoreAllMocks();
  });

  it("does not trust a device that cannot tell the length", async () => {
    decodesTo(1, 440);
    const decode = OfflineAudioContext.prototype.decodeAudioData;
    vi.spyOn(OfflineAudioContext.prototype, "decodeAudioData").mockImplementation(
      async (file) => ({ ...await decode(file), duration: NaN }),
    );
    await expect(voiceToMp3(recording, 60_000, never)).rejects.toThrow("bytes of MP3 for NaN s");
    vi.restoreAllMocks();
  });
});
