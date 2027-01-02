import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceAsWav } from "./voice-as-wav";

const RATE = 24_000;

function decodesTo(...channels: number[][]) {
  vi.stubGlobal("fetch", async (url: string) => new Response(url));
  vi.stubGlobal("OfflineAudioContext", class {
    constructor(_channels: number, _length: number, readonly sampleRate: number) {}
    async decodeAudioData() {
      return {
        length: channels[0].length, numberOfChannels: channels.length, sampleRate: this.sampleRate,
        getChannelData: (channel: number) => Float32Array.from(channels[channel]),
      };
    }
  });
}

async function read(wav: Blob) {
  const bytes = await wav.arrayBuffer();
  const view = new DataView(bytes);
  const text = (at: number) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  return {
    chunks: [text(0), text(8), text(12), text(36)],
    sizes: { file: u32(4) + 8, format: u32(16), data: u32(40) },
    format: { code: u16(20), channels: u16(22), rate: u32(24), bytesPerSecond: u32(28), frame: u16(32), bits: u16(34) },
    samples: Array.from({ length: (bytes.byteLength - 44) / 2 }, (_, i) => view.getInt16(44 + 2 * i, true)),
  };
}

describe("voiceAsWav", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("writes a plain WAV of the whole sound", async () => {
    decodesTo([0, 0.5, -0.5, 1, -1]);
    const wav = await voiceAsWav("blob:voice");
    expect(wav.type).toBe("audio/wav");
    expect(await read(wav)).toEqual({
      chunks: ["RIFF", "WAVE", "fmt ", "data"],
      sizes: { file: wav.size, format: 16, data: 10 },
      format: { code: 1, channels: 1, rate: RATE, bytesPerSecond: 2 * RATE, frame: 2, bits: 16 },
      samples: [0, 16383, -16383, 32767, -32767],
    });
  });

  it("keeps both channels, and a sound that is too loud does not flip over", async () => {
    decodesTo([0.5, 1.5], [0, -1.5]);
    const { format, samples } = await read(await voiceAsWav("blob:voice"));
    expect(format).toMatchObject({ channels: 2, bytesPerSecond: 4 * RATE, frame: 4 });
    expect(samples).toEqual([16383, 0, 32767, -32767]);
  });

  it("does not make a file of nothing", async () => {
    decodesTo([]);
    await expect(voiceAsWav("blob:voice")).rejects.toThrow("No sound");
  });
});
