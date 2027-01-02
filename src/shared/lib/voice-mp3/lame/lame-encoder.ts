/** The functions of lame-3.100.wasm. Pointers are offsets in its memory. */
interface LameExports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  malloc(bytes: number): number;
  free(pointer: number): void;
  /** Returns the encoder, 0 = refused. */
  enc_init(settings: number): number;
  /** Room for so many samples: a pointer to one pointer per channel. */
  enc_get_pcm(encoder: number, samples: number): number;
  /** Both return the number of bytes in enc_get_out_buf, or a negative error. */
  enc_encode(encoder: number, samples: number): number;
  enc_flush(encoder: number): number;
  enc_get_out_buf(encoder: number): number;
}

/** What lame-3.100.wasm calls. */
export const LAME_IMPORTS: WebAssembly.Imports = {
  wasi_snapshot_preview1: {
    proc_exit: (code: number) => { throw new Error(`LAME stopped with ${code}`); },
  },
  env: { emscripten_notify_memory_growth: () => {} },
};

export interface LameEncoder {
  /** Samples from -1 to 1. The MP3 lags behind: `finish` returns the rest. */
  encode(pcm: Float32Array): Uint8Array<ArrayBuffer>;
  finish(): Uint8Array<ArrayBuffer>;
}

/** One mono MP3 of a constant bit rate per instance. */
export function createLameEncoder(
  instance: WebAssembly.Instance,
  { sampleRate, kbps }: { sampleRate: number; kbps: number },
): LameEncoder {
  const lame = instance.exports as unknown as LameExports;
  lame._initialize();

  const settings = lame.malloc(20);
  const fields = new DataView(lame.memory.buffer, settings, 20);
  fields.setUint32(0, 1, true); // channels
  fields.setUint32(4, sampleRate, true);
  fields.setInt32(8, kbps, true);
  fields.setFloat32(12, -1, true); // quality of a variable bit rate: not used
  fields.setInt32(16, sampleRate, true); // of the MP3
  const encoder = lame.enc_init(settings);
  lame.free(settings);
  if (!encoder) throw new Error("LAME refused the settings");

  // Memory that grows gets a new buffer, so views are made after each call.
  const output = (size: number) => {
    if (size < 0) throw new Error(`LAME failed with ${size}`);
    return new Uint8Array(lame.memory.buffer, lame.enc_get_out_buf(encoder), size).slice();
  };
  return {
    encode(pcm) {
      const channels = lame.enc_get_pcm(encoder, pcm.length);
      if (!channels) throw new Error("LAME is out of memory");
      const [input] = new Uint32Array(lame.memory.buffer, channels, 1);
      new Float32Array(lame.memory.buffer, input, pcm.length).set(pcm);
      return output(lame.enc_encode(encoder, pcm.length));
    },
    finish: () => output(lame.enc_flush(encoder)),
  };
}
