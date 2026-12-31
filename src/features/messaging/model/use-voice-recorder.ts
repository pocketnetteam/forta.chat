import { ref } from "vue";
import { isNative } from "@/shared/lib/platform";
import { getRealGetUserMedia } from "@/shared/lib/native-webrtc";
import { useBugReport } from "@/features/bug-report";
import { tRaw } from "@/shared/lib/i18n";
import { withTimeout } from "@/shared/lib/with-timeout";
import { classifyMicError, sendDiag, SendError } from "./send-errors";
import { reportSendError } from "./send-error-bus";
import { interruptVoicePlayback } from "./use-audio-playback";
import { createRecordingPress } from "./recording-press";
import { resampleWaveform, WAVEFORM_SAMPLES } from "./voice-waveform";

export type RecorderState = "idle" | "recording" | "locked" | "preview";

export interface RecordedVoice {
  file: File;
  /** Whole seconds. */
  duration: number;
  waveform: number[];
}

/** Map MIME type to file extension */
const mimeToExt = (mime: string): string => {
  if (mime.includes("webm")) return "webm";
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
};

export function useVoiceRecorder() {
  const state = ref<RecorderState>("idle");
  const duration = ref(0);
  const waveformData = ref<number[]>([]);
  const recordedBlob = ref<Blob | null>(null);

  let mediaRecorder: MediaRecorder | null = null;
  /** Resolves once the recorder has stopped and its last data is here. */
  let ended: Promise<void> = Promise.resolve();
  let audioStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let durationTimer: ReturnType<typeof setInterval> | null = null;
  let waveformTimer: ReturnType<typeof setInterval> | null = null;
  let audioChunks: Blob[] = [];
  /** Every sample of the recording; `waveformData` keeps only the live tail. */
  let allSamples: number[] = [];
  let recordedMimeType = "";
  let startedAt = 0;
  /** Length of the finished recording. Taken from the clock: decoding a long
   *  recording to measure it takes seconds and hundreds of megabytes, and until
   *  it is saved a crash loses it. The outbox puts in the exact length. */
  let recordedSeconds = 0;
  const press = createRecordingPress();
  /** The recording is being turned into a file. */
  let isStopping = false;

  /** Compute RMS from frequency data (same as bastyon-chat generateRms) */
  const computeRms = (frequencies: Uint8Array): number => {
    const sum = frequencies.reduce((a, b) => a + b * b, 0);
    return +(Math.sqrt(sum / frequencies.length) / 255).toPrecision(3);
  };

  const startRecording = async () => {
    // The mic must not record the voice message playing out of the speaker.
    interruptVoicePlayback();
    try {
      sendDiag("voice:start");
      const gum = (isNative && getRealGetUserMedia()) || navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const opened = await press.open(() => gum({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      }));
      if (!opened) {
        sendDiag("voice:let-go-before-start");
        return;
      }
      audioStream = opened.stream;

      // Validate we got real audio tracks (not dummy from WebRTC proxy).
      // An empty track list is observable both when RECORD_AUDIO is silently
      // revoked on Android and when the WebRTC bridge returns a dummy stream
      // mid-call. Either way the user gets nothing — surface it as micDenied
      // so the banner appears instead of a silent state reset.
      const audioTracks = audioStream.getAudioTracks();
      if (audioTracks.length === 0 || !audioTracks[0].enabled) {
        console.error("[VoiceRecorder] No usable audio tracks — count:", audioTracks.length, "enabled:", audioTracks[0]?.enabled);
        audioStream.getTracks().forEach(t => t.stop());
        cleanup();
        reportSendError(new SendError("micDenied", "No usable audio tracks available", { kind: "audio" }));
        return;
      }
      sendDiag("voice:tracks-ok", { count: audioTracks.length });

      audioChunks = [];

      // Set up analyser for waveform
      audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(audioStream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      // Pick best supported MIME type for native MediaRecorder
      const mimeType =
        typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : "audio/mp4";
      recordedMimeType = mimeType;

      const recorder = new MediaRecorder(audioStream, { mimeType });
      mediaRecorder = recorder;

      recorder.addEventListener("dataavailable", (e: BlobEvent) => {
        if (e.data.size > 0) audioChunks.push(e.data);
      });
      ended = new Promise((resolve) => {
        // Small delay to ensure any final dataavailable has been processed
        recorder.addEventListener("stop", () => setTimeout(resolve, 100), { once: true });
      });
      // It ends by itself when the microphone goes away: a headset was switched
      // off. The preview keeps what there is, and shows that it is over.
      void ended.then(() => {
        if (mediaRecorder !== recorder || isStopping) return;
        sendDiag("voice:ended-by-device");
        void stopAndPreview();
      });

      // Start without timeslice — one continuous stream, no chunk boundary artifacts
      recorder.start();
      startedAt = performance.now();
      duration.value = 0;
      waveformData.value = [];
      allSamples = [];

      state.value = opened.isHandsFree ? "locked" : "recording";

      // Duration timer
      durationTimer = setInterval(() => {
        duration.value++;
      }, 1000);

      // Waveform sampling (every 50ms, keep last 50 samples)
      const freqData = new Uint8Array(analyser.frequencyBinCount);
      waveformTimer = setInterval(() => {
        if (analyser) {
          analyser.getByteFrequencyData(freqData);
          const rms = computeRms(freqData);
          waveformData.value = [...waveformData.value.slice(-49), rms];
          allSamples.push(rms);
        }
      }, 50);
    } catch (e) {
      console.error("Failed to start recording:", e);
      const classified = classifyMicError(e);
      sendDiag("voice:start-failed", { kind: classified.kind });
      // micDenied is the user-actionable case (Settings → Permissions →
      // Microphone). Show a typed banner instead of the bug-report modal so
      // the user knows what to do. Everything else still routes to the bug
      // report so we get the stack on the unhappy paths we don't yet know
      // about.
      if (classified.kind === "micDenied") {
        reportSendError(classified);
      } else {
        reportSendError(classified);
        useBugReport().open({ context: tRaw("bugReport.ctx.voiceRecord"), error: e });
      }
      cleanup();
    }
  };

  const cleanup = () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    if (durationTimer) { clearInterval(durationTimer); durationTimer = null; }
    if (waveformTimer) { clearInterval(waveformTimer); waveformTimer = null; }
    if (audioStream) { audioStream.getTracks().forEach(t => t.stop()); audioStream = null; }
    if (audioContext) { audioContext.close(); audioContext = null; }
    analyser = null;
    mediaRecorder = null;
  };

  /** Stop recording and get blob (used internally) */
  const stopRecorder = async (): Promise<Blob | null> => {
    if (!mediaRecorder || isStopping) return null;
    isStopping = true;
    recordedSeconds = Math.round((performance.now() - startedAt) / 1000);
    if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
    // Safety timeout — in case the stop event never fires
    await withTimeout(ended, 3000, "Voice recorder").catch(() => {});
    const blob = audioChunks.length > 0 ? new Blob(audioChunks, { type: recordedMimeType }) : null;
    cleanup();
    isStopping = false;
    return blob;
  };

  /** Stop and immediately return blob + metadata for sending */
  const stopAndSend = async (): Promise<RecordedVoice | null> => {
    if (press.isOpening()) {
      press.release();
      return null;
    }
    // The device has ended it, and only now the finger is lifted.
    if (state.value === "preview") return sendPreview();
    const letGoAt = performance.now();
    const blob = await stopRecorder();
    if (!blob || blob.size === 0) {
      state.value = "idle";
      return null;
    }
    sendDiag("voice:stopped", { stopMs: Math.round(performance.now() - letGoAt), seconds: recordedSeconds });
    state.value = "idle";
    return recordedSeconds < 1 ? null : toVoice(blob);
  };

  const toVoice = (blob: Blob): RecordedVoice => ({
    file: new File([blob], `voice_${Date.now()}.${mimeToExt(blob.type)}`, { type: blob.type }),
    duration: recordedSeconds,
    waveform: resampleWaveform(allSamples, WAVEFORM_SAMPLES),
  });

  /** Stop recording and enter preview mode */
  const stopAndPreview = async () => {
    const blob = await stopRecorder();
    if (!blob || blob.size === 0) {
      state.value = "idle";
      return;
    }
    recordedBlob.value = blob;
    state.value = "preview";
  };

  /** Send from preview mode */
  const sendPreview = async (): Promise<RecordedVoice | null> => {
    const blob = recordedBlob.value;
    if (!blob) return null;
    recordedBlob.value = null; // a second tap must not send it again
    state.value = "idle";
    return toVoice(blob);
  };

  /** Start recording and immediately go to locked (hands-free) mode — for desktop click */
  const startAndLock = async () => {
    await startRecording();
    if (state.value === "recording") {
      state.value = "locked";
    }
  };

  const lock = () => {
    press.lock();
    if (state.value === "recording") {
      state.value = "locked";
    }
  };

  const cancel = () => {
    press.cancel();
    audioChunks = [];
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    }
    cleanup();
    recordedBlob.value = null;
    state.value = "idle";
  };

  /** The composer goes away, and with it every button that could stop the
   *  microphone. A recording that is being sent is finished first. */
  const dispose = () => {
    if (!isStopping) cancel();
  };

  return {
    state, duration, waveformData, recordedBlob,
    startRecording, startAndLock, stopAndSend, stopAndPreview, sendPreview,
    lock, cancel, dispose,
  };
}
