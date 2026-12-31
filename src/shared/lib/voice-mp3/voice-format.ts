/** How voice messages are sent: MP3, mono, constant bit rate. Every client can
 *  play and decode it, and it is what Bastyon's own recorder sends.
 *  24 kHz keeps speech up to 11 kHz; 48 kbit/s is 6 KB a second, against the
 *  15.5 KB of a recording. */
export const VOICE_SAMPLE_RATE = 24_000;
export const VOICE_KBPS = 48;
export const VOICE_MIME = "audio/mpeg";

/** To the worker: first the encoder (lame-3.100.wasm), then the samples piece by
 *  piece, and null for the end. */
export type EncodeRequest =
  | { lame: ArrayBuffer }
  | { pcm: Float32Array<ArrayBuffer> | null };

/** One answer per request. */
export interface EncodeResponse {
  mp3?: Uint8Array<ArrayBuffer>;
  error?: string;
}
