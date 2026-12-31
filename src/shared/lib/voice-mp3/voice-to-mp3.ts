import { withDeadline, withTimeout } from "@/shared/lib/with-timeout";
import lameUrl from "./lame/lame-3.100.wasm?url";
import { VOICE_KBPS, VOICE_MIME, VOICE_SAMPLE_RATE, type EncodeRequest, type EncodeResponse } from "./voice-format";
// Built as a classic script: WebViews before Chrome 80 have no module workers.
import Mp3Worker from "./voice-mp3.worker?worker";

/** The worker gets ten seconds of sound at a time, so it can be stopped, and
 *  shows that it lives. */
const SLICE_SAMPLES = 10 * VOICE_SAMPLE_RATE;
/** For one request. An old phone needs about a second for a slice. */
const WORKER_ANSWER_MS = 10_000;

const BYTES_PER_SECOND = VOICE_KBPS * 1000 / 8;
/** The encoder's own delay and the last frame. */
const MAX_EXTRA_SECONDS = 0.2;

export interface VoiceMp3 {
  mp3: Blob;
  seconds: number;
  decodeMs: number;
  encodeMs: number;
}

/** Where this returns false, voiceToMp3 has nothing to work with. */
export function canEncodeVoice(): boolean {
  return typeof OfflineAudioContext !== "undefined" && typeof Worker !== "undefined"
    && typeof WebAssembly !== "undefined";
}

/** Re-encode a recording that this device can decode. Neither step holds the
 *  screen: the browser decodes on a thread of its own, the encoder is a worker. */
export function voiceToMp3(recording: Blob, limitMs: number, signal: AbortSignal): Promise<VoiceMp3> {
  return withDeadline(async (stop) => {
    const startedAt = performance.now();
    // Blob.arrayBuffer is missing before Chrome 76.
    const file = await new Response(recording).arrayBuffer();
    // An offline context never asks the device for its loudspeaker.
    const sound = await new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE).decodeAudioData(file);
    const decodedAt = performance.now();
    const mp3 = await encode(sound, stop);
    const extraSeconds = mp3.size / BYTES_PER_SECOND - sound.duration;
    const isWhole = sound.length > 0 && extraSeconds >= 0 && extraSeconds <= MAX_EXTRA_SECONDS;
    if (!isWhole) throw new Error(`${mp3.size} bytes of MP3 for ${sound.duration} s`);
    return {
      mp3,
      seconds: sound.duration,
      decodeMs: Math.round(decodedAt - startedAt),
      encodeMs: Math.round(performance.now() - decodedAt),
    };
  }, limitMs, "Voice conversion", signal);
}

async function encode(sound: AudioBuffer, signal: AbortSignal): Promise<Blob> {
  // Loaded by the page, like all its files: in an Android WebView the requests of
  // a worker take another way.
  const lame = await (await fetch(lameUrl)).arrayBuffer();
  if (signal.aborted) throw new DOMException("Voice conversion stopped", "AbortError");
  const worker = new Mp3Worker();
  const stop = () => worker.terminate();
  signal.addEventListener("abort", stop, { once: true });

  const ask = (request: EncodeRequest, ...moved: ArrayBuffer[]) => {
    const answer = new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      worker.onmessage = ({ data: { mp3, error } }: MessageEvent<EncodeResponse>) => {
        if (mp3) resolve(mp3);
        else reject(new Error(error || "MP3 worker failed"));
      };
      worker.onerror = (e) => reject(new Error(`MP3 worker: ${e.message || "not loaded"}`));
      worker.postMessage(request, moved);
    });
    return withTimeout(answer, WORKER_ANSWER_MS, "MP3 worker");
  };

  try {
    await ask({ lame }, lame);
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (let at = 0; at < sound.length; at += SLICE_SAMPLES) {
      const pcm = monoSlice(sound, at);
      parts.push(await ask({ pcm }, pcm.buffer));
    }
    parts.push(await ask({ pcm: null }));
    return new Blob(parts, { type: VOICE_MIME });
  } finally {
    signal.removeEventListener("abort", stop);
    worker.terminate();
  }
}

/** All channels mixed: on a stereo microphone the voice may be on either. */
function monoSlice(sound: AudioBuffer, from: number): Float32Array<ArrayBuffer> {
  const mix = new Float32Array(Math.min(SLICE_SAMPLES, sound.length - from));
  sound.copyFromChannel(mix, 0, from);
  if (sound.numberOfChannels === 1) return mix;
  const other = new Float32Array(mix.length);
  for (let channel = 1; channel < sound.numberOfChannels; channel++) {
    sound.copyFromChannel(other, channel, from);
    for (let i = 0; i < mix.length; i++) mix[i] += other[i];
  }
  for (let i = 0; i < mix.length; i++) mix[i] /= sound.numberOfChannels;
  return mix;
}
