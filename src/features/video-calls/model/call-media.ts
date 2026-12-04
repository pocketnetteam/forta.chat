/**
 * Local media controls of the active call: mute, camera, screen share, device switching and the
 * saved-device restore. Split out of call-service.ts; each function reads the call store itself.
 */
import type { MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { getMatrixClientService } from "@/entities/matrix";
import { useCallStore } from "@/entities/call";
import { onScreenShareEnded } from "./screen-share-end";
import { isIOS } from "@/shared/lib/platform";
import { beginCameraCommand } from "./ios-camera-handoff";
import { updateFeeds } from "./call-feeds";

/**
 * Lightweight: just store device IDs in mediaHandler so the SDK uses them
 * in its initial getUserMedia constraints. This is best-effort ({ideal}).
 * The real fix is applySavedDevicesExact() which runs after call connects.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function hintStoredDevices(client: any) {
  try {
    const mediaHandler = client?.getMediaHandler?.();
    if (!mediaHandler) return;
    const savedAudio = localStorage.getItem("bastyon_call_audio_device") ?? "";
    const savedVideo = localStorage.getItem("bastyon_call_video_device") ?? "";
    if (savedAudio || savedVideo) {
      mediaHandler.restoreMediaSettings(savedAudio, savedVideo);
    }
  } catch (e) {
    console.warn("[call-service] hintStoredDevices error:", e);
  }
}

/**
 * After call connects, check if current tracks match saved preferences.
 * If not, apply with {exact} constraint via sender.replaceTrack().
 */
export async function applySavedDevicesExact(call: MatrixCall) {
  try {
    const savedAudio = localStorage.getItem("bastyon_call_audio_device") ?? "";
    const savedVideo = localStorage.getItem("bastyon_call_video_device") ?? "";
    if (!savedAudio && !savedVideo) return;

    const localStream = call.localUsermediaStream;
    if (!localStream) return;

    // Check audio
    if (savedAudio) {
      const currentAudioTrack = localStream.getAudioTracks()[0];
      const currentAudioId = currentAudioTrack?.getSettings()?.deviceId ?? "";
      if (currentAudioId !== savedAudio) {
        await setAudioDevice(savedAudio);
      }
    }

    // Check video
    if (savedVideo && ownsLiveCamera(call)) {
      const currentVideoTrack = localStream.getVideoTracks()[0];
      if (currentVideoTrack) {
        const currentVideoId = currentVideoTrack.getSettings()?.deviceId ?? "";
        if (currentVideoId !== savedVideo) {
          await setVideoDevice(savedVideo);
        }
      }
    }
  } catch (e) {
    console.warn("[call-service] applySavedDevicesExact error:", e);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getClient(): any {
  return getMatrixClientService().client;
}

// One capture operation at a time per SDK call. An old permission prompt can
// still be pending when the next call takes the slot.
const cameraChanges = new WeakMap<MatrixCall, Promise<boolean | undefined>>();

function ownsLiveCamera(call: MatrixCall): boolean {
  return useCallStore().matrixCall === call && call.state !== "ended";
}

let stopScreenShareWatch: (() => void) | null = null;

export async function toggleMute() {
  const callStore = useCallStore();
  const call = callStore.matrixCall as MatrixCall | null;
  if (!call) return;

  try {
    const muted = call.isMicrophoneMuted();
    await call.setMicrophoneMuted(!muted);
    callStore.audioMuted = !muted;
  } catch (e) {
    console.error("[call-service] toggleMute error:", e);
  }
}

async function applyCameraMute(call: MatrixCall, muted: boolean, restoreDevice: boolean) {
  if (!ownsLiveCamera(call)) return;
  let actualMuted: boolean;
  try {
    const outgoing = isIOS && useCallStore().activeCall?.direction === "outgoing" && call.state === "connected";
    if (outgoing) {
      const receipt = beginCameraCommand(call);
      actualMuted = !muted && restoreDevice ? await call.setLocalVideoMuted(false, receipt) : await call.setLocalVideoMuted(muted);
    } else {
      actualMuted = await call.setLocalVideoMuted(muted);
    }
  } catch (e) {
    console.error("[call-service] setLocalVideoMuted error:", e);
    if (!ownsLiveCamera(call)) return;
    actualMuted = call.isLocalVideoMuted();
  }
  if (!ownsLiveCamera(call)) return;

  const callStore = useCallStore();
  callStore.videoMuted = actualMuted;
  if (!actualMuted && callStore.activeCall?.type === "voice") {
    callStore.setActiveCall({ ...callStore.activeCall, type: "video" });
  }
  updateFeeds(call);

  if (restoreDevice && !actualMuted) {
    const saved = localStorage.getItem("bastyon_call_video_device");
    const current = call.localUsermediaStream?.getVideoTracks()[0]?.getSettings().deviceId;
    if (saved && current && current !== saved) {
      await setVideoDevice(saved);
    }
  }
  return ownsLiveCamera(call) ? actualMuted : undefined;
}

async function changeCameraMute(call: MatrixCall, muted: boolean, fromToggle: boolean) {
  const previous = cameraChanges.get(call);
  // Web taps toggle the displayed state, which hasn't changed yet. Native taps
  // carry an explicit desired state, and need to run in order.
  if (previous && fromToggle) return;
  const apply = () => applyCameraMute(call, muted, fromToggle);
  const change = previous ? previous.then(apply, apply) : apply();
  cameraChanges.set(call, change);
  try {
    return await change;
  } catch (e) {
    console.error("[call-service] camera control failed:", e);
  } finally {
    if (cameraChanges.get(call) === change) cameraChanges.delete(call);
  }
}

export async function toggleCamera() {
  const callStore = useCallStore();
  const call = callStore.matrixCall as MatrixCall | null;
  if (call) await changeCameraMute(call, !callStore.videoMuted, true);
}

export async function toggleScreenShare() {
  const callStore = useCallStore();
  const call = callStore.matrixCall as MatrixCall | null;
  if (!call) return;

  try {
    const wasEnabled = callStore.screenSharing;
    const newState = await call.setScreensharingEnabled(!wasEnabled);
    // setScreensharingEnabled returns the actual new state (true=sharing, false=not)
    callStore.screenSharing = newState;
    stopScreenShareWatch?.();
    stopScreenShareWatch = null;
    if (newState) {
      // Stopped from the browser's own "Stop sharing" control: tear the
      // feed down the same way the in-app button does.
      stopScreenShareWatch = onScreenShareEnded(call.localScreensharingStream, () => {
        stopScreenShareWatch = null;
        if (callStore.matrixCall !== call || !callStore.screenSharing) return;
        void toggleScreenShare();
      });
    }
    updateFeeds(call);
  } catch (e) {
    console.error("[call-service] toggleScreenShare error:", e);
    // On error, ensure state reflects reality
    callStore.screenSharing = false;
  }
}

/**
 * Switch audio input device mid-call.
 *
 * Bypasses SDK's mediaHandler.setAudioInput which uses {ideal} constraint
 * (browser can silently return the old device). Instead we:
 * 1. getUserMedia with {exact: deviceId}
 * 2. sender.replaceTrack on the peer connection
 * 3. swap the track in the local MediaStream
 * 4. sync mediaHandler's stored input ID
 */
export async function setAudioDevice(deviceId: string) {
  const callStore = useCallStore();
  try {
    const call = callStore.matrixCall as MatrixCall | null;
    if (!call) return;

    // 1. Acquire new track with {exact} constraint
    const newStream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: deviceId } },
    });
    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) {
      newStream.getTracks().forEach(t => t.stop());
      console.error("[call-service] setAudioDevice: no audio track obtained");
      return;
    }
    // A fresh track starts enabled, and the SDK mutes by disabling the
    // track: without this a muted user goes live on the new mic.
    newTrack.enabled = !call.isMicrophoneMuted();

    // 2. Replace track on the WebRTC sender
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pc: RTCPeerConnection | undefined = (call as any).peerConn;
    if (pc) {
      const audioSender = pc.getSenders().find((s) => s.track?.kind === "audio");
      if (audioSender) {
        await audioSender.replaceTrack(newTrack);
      } else {
        console.warn("[call-service] No audio sender found on peer connection");
      }
    }
    // A mute pressed while replaceTrack ran disabled the old track only
    // (review 2026-10-08, TS4); take the state again before the swap.
    newTrack.enabled = !call.isMicrophoneMuted();

    // 3. Swap track in local MediaStream so UI reflects new device
    const localStream = call.localUsermediaStream;
    if (localStream) {
      const oldTrack = localStream.getAudioTracks()[0];
      if (oldTrack) {
        localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      localStream.addTrack(newTrack);
    }

    // 4. Sync mediaHandler's stored ID (so future calls use this device)
    const client = getClient();
    const mediaHandler = client?.getMediaHandler?.();
    if (mediaHandler?.restoreMediaSettings) {
      const savedVideo = localStorage.getItem("bastyon_call_video_device") ?? "";
      mediaHandler.restoreMediaSettings(deviceId, savedVideo);
    }

    updateFeeds(call);
  } catch (e) {
    console.error("[call-service] setAudioDevice error:", e);
  }
}

/**
 * Switch video input device mid-call.
 *
 * Same bypass as setAudioDevice — uses {exact} constraint directly.
 */
export async function setVideoDevice(deviceId: string) {
  const call = useCallStore().matrixCall as MatrixCall | null;
  const pc = call?.peerConn;
  if (!call || !pc || !ownsLiveCamera(call)) return;
  // The native peer accepts only hasVideo and returns a placeholder track.
  // A WebView device ID cannot select its camera; starting capture here
  // would reopen the camera even when muted. CallActivity owns camera flips.
  if ("getUserMediaForCall" in pc) return;
  let unadopted: MediaStreamTrack | undefined;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId } } });
    const track = stream.getVideoTracks()[0];
    if (!track) {
      stream.getTracks().forEach(t => t.stop());
      console.error("[call-service] setVideoDevice: no video track obtained");
      return;
    }
    unadopted = track;
    const localStream = call.localUsermediaStream;
    if (!ownsLiveCamera(call) || !localStream) return;

    track.enabled = !call.isLocalVideoMuted();
    const sender = pc.getSenders().find(candidate => candidate.track?.kind === "video");
    if (sender) await sender.replaceTrack(track);
    else console.warn("[call-service] No video sender found on peer connection");
    if (!ownsLiveCamera(call)) return;

    // A mute pressed during replaceTrack disabled the old track.
    track.enabled = !call.isLocalVideoMuted();
    const oldTrack = localStream.getVideoTracks()[0];
    if (oldTrack) {
      localStream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    localStream.addTrack(track);
    unadopted = undefined;
    const mediaHandler = getClient()?.getMediaHandler?.();
    if (mediaHandler?.restoreMediaSettings) {
      mediaHandler.restoreMediaSettings(localStorage.getItem("bastyon_call_audio_device") ?? "", deviceId);
    }
    updateFeeds(call);
  } catch (e) {
    console.error("[call-service] setVideoDevice error:", e);
  } finally {
    unadopted?.stop();
  }
}

/** Called from native CallActivity video toggle — triggers SDK renegotiation */
export async function setLocalVideoMuted(muted: boolean) {
  const call = useCallStore().matrixCall as MatrixCall | null;
  if (call) return changeCameraMute(call, muted, false);
}
