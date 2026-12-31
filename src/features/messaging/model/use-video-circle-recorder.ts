import { ref, type Ref } from "vue";
import { isNative } from "@/shared/lib/platform";
import { getRealGetUserMedia } from "@/shared/lib/native-webrtc";
import { useBugReport } from "@/features/bug-report";
import { tRaw } from "@/shared/lib/i18n";
import { interruptVoicePlayback } from "./use-audio-playback";
import { createRecordingPress } from "./recording-press";

export type VideoRecorderState = "idle" | "recording" | "locked" | "preview";

const MAX_DURATION = 60;

const MIME_CANDIDATES = [
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

function getSupportedMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  for (const mime of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  // Empty string lets MediaRecorder choose its default codec
  return "";
}

export function useVideoCircleRecorder() {
  const state = ref<VideoRecorderState>("idle");
  const duration = ref(0);
  const recordedBlob = ref<Blob | null>(null);
  const videoStream: Ref<MediaStream | null> = ref(null);

  let mediaRecorder: MediaRecorder | null = null;
  let durationTimer: ReturnType<typeof setInterval> | null = null;
  let videoChunks: Blob[] = [];
  let mimeType = "";
  const press = createRecordingPress();
  /** The recording is being turned into a file. */
  let isStopping = false;

  const cleanup = () => {
    if (durationTimer) { clearInterval(durationTimer); durationTimer = null; }
    if (videoStream.value) {
      videoStream.value.getTracks().forEach(t => t.stop());
      videoStream.value = null;
    }
    mediaRecorder = null;
  };

  const startRecording = async () => {
    // The mic must not record the voice message playing out of the speaker.
    interruptVoicePlayback();
    try {
      const gum = (isNative && getRealGetUserMedia()) || navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const opened = await press.open(() => gum({
        video: { facingMode: "user", width: { ideal: 480 }, height: { ideal: 480 } },
        audio: true,
      }));
      if (!opened) return;
      const { stream, isHandsFree } = opened;

      // Validate real tracks (not dummy from WebRTC proxy)
      const vt = stream.getVideoTracks();
      const at = stream.getAudioTracks();
      if (vt.length === 0 || at.length === 0 || !vt[0].enabled || !at[0].enabled) {
        console.error("[VideoCircle] Missing or disabled tracks — video:", vt.length, "audio:", at.length,
          "vEnabled:", vt[0]?.enabled, "aEnabled:", at[0]?.enabled);
        stream.getTracks().forEach(t => t.stop());
        cleanup();
        return;
      }
      videoStream.value = stream;
      videoChunks = [];
      mimeType = getSupportedMimeType();
      console.log("[VideoCircle] Started — video:", vt.length, "audio:", at.length, "mime:", mimeType);

      mediaRecorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      // Read actual mimeType from recorder (may differ from requested when empty)
      if (!mimeType && mediaRecorder.mimeType) {
        mimeType = mediaRecorder.mimeType;
      }

      mediaRecorder.addEventListener("dataavailable", (e: BlobEvent) => {
        if (e.data.size > 0) videoChunks.push(e.data);
      });

      mediaRecorder.start(1000);
      duration.value = 0;

      state.value = isHandsFree ? "locked" : "recording";

      durationTimer = setInterval(() => {
        duration.value++;
        // Only a tap sends. The preview keeps the recording until then.
        if (duration.value === MAX_DURATION) void stopAndPreview();
      }, 1000);
    } catch (e) {
      console.error("Failed to start video recording:", e);
      useBugReport().open({ context: tRaw("bugReport.ctx.videoRecord"), error: e });
      cleanup();
    }
  };

  const stopRecorder = (): Promise<Blob | null> => {
    return new Promise((resolve) => {
      if (!mediaRecorder || mediaRecorder.state === "inactive") {
        resolve(null);
        return;
      }

      isStopping = true;
      let isFinished = false;
      const finish = () => {
        if (isFinished) return; // a stop event after the timeout
        isFinished = true;
        const blob = videoChunks.length > 0 ? new Blob(videoChunks, { type: mimeType }) : null;
        cleanup();
        isStopping = false;
        resolve(blob);
      };
      const timeout = setTimeout(finish, 3000);

      mediaRecorder.addEventListener("stop", () => {
        clearTimeout(timeout);
        setTimeout(finish, 100);
      }, { once: true });

      mediaRecorder.stop();
    });
  };

  const stopAndSend = async (): Promise<{ file: File; duration: number } | null> => {
    if (press.isOpening()) {
      press.release();
      return null;
    }
    // It has reached its time limit, and only now the finger is lifted.
    if (state.value === "preview") return sendPreview();
    const currentDuration = duration.value;
    const blob = await stopRecorder();
    if (!blob || blob.size === 0 || currentDuration < 1) {
      state.value = "idle";
      return null;
    }
    state.value = "idle";
    const ext = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
    const file = new File([blob], `video_circle_${Date.now()}.${ext}`, { type: mimeType });
    return { file, duration: currentDuration };
  };

  const stopAndPreview = async () => {
    const blob = await stopRecorder();
    if (!blob || blob.size === 0) {
      state.value = "idle";
      return;
    }
    recordedBlob.value = blob;
    state.value = "preview";
  };

  const sendPreview = async (): Promise<{ file: File; duration: number } | null> => {
    const blob = recordedBlob.value;
    if (!blob) return null;
    const dur = duration.value;
    recordedBlob.value = null;
    state.value = "idle";
    const ext = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
    const file = new File([blob], `video_circle_${Date.now()}.${ext}`, { type: mimeType });
    return { file, duration: dur };
  };

  const startAndLock = async () => {
    await startRecording();
    if (state.value === "recording") {
      state.value = "locked";
    }
  };

  const lock = () => {
    press.lock();
    if (state.value === "recording") state.value = "locked";
  };

  const cancel = () => {
    press.cancel();
    videoChunks = [];
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    }
    cleanup();
    recordedBlob.value = null;
    state.value = "idle";
  };

  /** The composer goes away, and with it every button that could stop the
   *  camera. A recording that is being sent is finished first. */
  const dispose = () => {
    if (!isStopping) cancel();
  };

  return {
    state, duration, recordedBlob, videoStream,
    startRecording, startAndLock, stopAndSend, stopAndPreview, sendPreview,
    lock, cancel, dispose,
  };
}
