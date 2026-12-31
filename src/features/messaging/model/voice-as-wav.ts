/** Enough for speech, at half the memory of 48 kHz. */
const SAMPLE_RATE = 24_000;
const MAX_SAMPLE = 0x7fff;

/** The sound of a voice message as a WAV file, which every `<audio>` plays. For a
 *  device that can decode the message but refuses to play its file. */
export async function voiceAsWav(url: string): Promise<Blob> {
  const file = await (await fetch(url)).arrayBuffer();
  const sound = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(file);
  if (sound.length === 0) throw new Error("No sound in the voice message");

  const channels = sound.numberOfChannels;
  const samples = new Int16Array(sound.length * channels);
  for (let channel = 0; channel < channels; channel++) {
    const from = sound.getChannelData(channel);
    for (let i = 0; i < from.length; i++) {
      samples[i * channels + channel] = Math.max(-1, Math.min(1, from[i])) * MAX_SAMPLE;
    }
  }
  return new Blob([wavHeader(channels, sound.sampleRate, samples.byteLength), samples], { type: "audio/wav" });
}

/** 44 bytes. All numbers of a WAV are little-endian, like every phone and computer the app runs on. */
function wavHeader(channels: number, sampleRate: number, dataBytes: number): Uint32Array<ArrayBuffer> {
  const frameBytes = channels * 2;
  return new Uint32Array([
    0x46464952, 36 + dataBytes, 0x45564157, // "RIFF", the rest of the file, "WAVE"
    0x20746d66, 16, // "fmt ", its length
    channels << 16 | 1, // plain samples (1)
    sampleRate, sampleRate * frameBytes,
    16 << 16 | frameBytes, // bits of a sample
    0x61746164, dataBytes, // "data"
  ]);
}
