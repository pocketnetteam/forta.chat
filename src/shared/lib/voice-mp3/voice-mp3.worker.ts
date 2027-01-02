/** Web Worker: encodes one voice message, see voice-to-mp3.ts. */

import { createLameEncoder, LAME_IMPORTS, type LameEncoder } from "./lame/lame-encoder";
import { VOICE_KBPS, VOICE_SAMPLE_RATE, type EncodeRequest, type EncodeResponse } from "./voice-format";

const scope = self as unknown as Worker;
let encoder: LameEncoder;

async function handle(request: EncodeRequest): Promise<Uint8Array<ArrayBuffer>> {
  if ("lame" in request) {
    const { instance } = await WebAssembly.instantiate(request.lame, LAME_IMPORTS);
    encoder = createLameEncoder(instance, { sampleRate: VOICE_SAMPLE_RATE, kbps: VOICE_KBPS });
    return new Uint8Array();
  }
  return request.pcm ? encoder.encode(request.pcm) : encoder.finish();
}

scope.onmessage = async ({ data }: MessageEvent<EncodeRequest>) => {
  let answer: EncodeResponse;
  try {
    answer = { mp3: await handle(data) };
  } catch (e) {
    answer = { error: e instanceof Error ? e.message : String(e) };
  }
  scope.postMessage(answer, answer.mp3 ? [answer.mp3.buffer] : []);
};
