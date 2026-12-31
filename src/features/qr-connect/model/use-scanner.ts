import { onScopeDispose, readonly, ref, type Ref } from "vue";
import { isNative } from "@/shared/lib/platform";
import { createVideoReader } from "../lib/code-reader";

export type ScannerState =
  | "off"
  /** The person may be looking at the permission question. */
  | "starting"
  | "on"
  /** No permission. */
  | "blocked"
  | "missing"
  /** Another app has it, or it stopped. */
  | "busy"
  /** No camera access at all here, for example on a page without https. */
  | "unsupported";

/** Only the width: with both, Chromium cuts a picture of another shape to fit. */
const CAMERA: MediaStreamConstraints = {
  video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
  audio: false,
};
/** Between two looks. An old phone needs as long again for the look itself. */
const PAUSE_MS = 120;

const PROBLEMS: Record<string, ScannerState> = {
  NotAllowedError: "blocked",
  SecurityError: "blocked",
  NotFoundError: "missing",
  OverconstrainedError: "missing",
  NotSupportedError: "unsupported",
};

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

const canLight = (track: MediaStreamTrack) =>
  (track.getCapabilities?.() as MediaTrackCapabilities & { torch?: boolean } | undefined)?.torch === true;

/** A webcam above the screen is a mirror for whoever holds a code in front of it. */
const isMirror = (track: MediaStreamTrack) => {
  const { facingMode } = track.getSettings();
  return facingMode === "user" || (!facingMode && !isNative);
};

/**
 * The camera, and a look at its picture several times a second. qr-scanner reads the
 * codes, but does not run the camera: it asks for permission again and again after a
 * refusal, hides the reason, and lets the camera run on for a moment after its stop.
 */
export function useScanner(video: Readonly<Ref<HTMLVideoElement | undefined>>, onLook: (text: string | null) => void) {
  const state = ref<ScannerState>("off");
  const isMirrored = ref(false);
  const hasLight = ref(false);
  const isLightOn = ref(false);
  let stream: MediaStream | null = null;
  /** Counts starts and stops. An answer to the permission question can come when
   *  nobody wants the camera any more. */
  let run = 0;

  function end(next: ScannerState): void {
    run++;
    if (stream) stopTracks(stream);
    stream = null;
    if (video.value) video.value.srcObject = null;
    hasLight.value = false;
    isLightOn.value = false;
    state.value = next;
  }
  const stop = () => end("off");
  onScopeDispose(stop);

  /** Looks until this start is over. */
  async function watchVideo(element: HTMLVideoElement, track: MediaStreamTrack, isOver: () => boolean): Promise<void> {
    const reader = await createVideoReader(element);
    let hasWarned = false;
    try {
      while (!isOver()) {
        const text = await reader.read().catch((e) => {
          if (!hasWarned) console.warn("[qr-scanner] could not read the picture:", e);
          hasWarned = true;
          return null;
        });
        if (isOver()) return;
        onLook(text);
        hasLight.value ||= canLight(track); // some phones tell only after a moment
        await new Promise((resolve) => { setTimeout(resolve, PAUSE_MS); });
      }
    } finally {
      reader.close();
    }
  }

  async function start(): Promise<void> {
    stop();
    const current = run;
    const isOver = () => current !== run;
    const element = video.value;
    if (!element || !navigator.mediaDevices?.getUserMedia) return end("unsupported");
    state.value = "starting";
    try {
      const opened = await navigator.mediaDevices.getUserMedia(CAMERA);
      if (isOver()) return stopTracks(opened);
      stream = opened;
      const [track] = opened.getVideoTracks();
      track.addEventListener("ended", () => { if (!isOver()) end("busy"); });
      isMirrored.value = isMirror(track);
      element.srcObject = opened;
      await element.play();
      if (isOver()) return;
      state.value = "on";
      await watchVideo(element, track, isOver);
    } catch (e) {
      if (isOver()) return;
      console.warn("[qr-scanner] no camera:", e);
      end(PROBLEMS[(e as Error | null)?.name ?? ""] ?? "busy");
    }
  }

  async function switchLight(): Promise<void> {
    const wanted: MediaTrackConstraintSet & { torch: boolean } = { torch: !isLightOn.value };
    try {
      await stream?.getVideoTracks()[0].applyConstraints({ advanced: [wanted] });
      isLightOn.value = !!stream && wanted.torch;
    } catch (e) {
      console.warn("[qr-scanner] the light does not switch:", e);
    }
  }

  return {
    state: readonly(state),
    isMirrored: readonly(isMirrored),
    hasLight: readonly(hasLight),
    isLightOn: readonly(isLightOn),
    start,
    stop,
    switchLight,
  };
}
