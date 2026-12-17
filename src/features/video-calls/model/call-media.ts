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
import { bindWebMicrophone, changeWebMicrophone } from "./android-web-microphone";
import { cancelRecapture, muteRequest, queueMicrophoneChange, recapture, watchMicrophone } from "./microphone-recapture";
export { watchMicrophone, unwatchMicrophone } from "./microphone-recapture";
import { syncAndroidMicrophone } from "./android-microphone";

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
    if (savedAudio && ownsLiveCall(call)) {
      const currentAudioTrack = localStream.getAudioTracks()[0];
      const currentAudioId = currentAudioTrack?.getSettings()?.deviceId ?? "";
      if (currentAudioId !== savedAudio || currentAudioTrack?.readyState === "ended") {
        await setAudioDevice(savedAudio);
      }
    }

    // Check video
    if (savedVideo && ownsLiveCall(call)) {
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

function ownsLiveCall(call: MatrixCall): boolean {
  return useCallStore().matrixCall === call && call.state !== "ended";
}

let stopScreenShareWatch: (() => void) | null = null;

function microphoneSender(call: MatrixCall) {
  const screenAudio = call.localScreensharingStream?.getAudioTracks();
  return call.peerConn?.getSenders().find(s => s.track?.kind === "audio" && !screenAudio?.includes(s.track));
}

function notifyMicrophoneState(call: MatrixCall) {
  void call.sendMetadataUpdate().catch(e => console.warn("[call-service] microphone metadata update failed:", e));
}

export async function toggleMute() {
  const callStore = useCallStore();
  const call = callStore.matrixCall as MatrixCall | null;
  if (!call || !ownsLiveCall(call)) return;

  if (call.peerConn && "getUserMediaForCall" in call.peerConn) {
    await syncAndroidMicrophone(call, !callStore.audioMuted);
    return;
  }

  const feed = call.localUsermediaFeed;
  const hasMic = feed?.stream.getAudioTracks().some(track => track.readyState !== "ended");
  const requestedMute = !(feed && !hasMic ? callStore.audioMuted : call.isMicrophoneMuted());
  await changeWebMicrophone(call, requestedMute, applyBrowserMicrophoneMute);
}

export async function applyBrowserMicrophoneMute(call: MatrixCall, requestedMute: boolean, stillCurrent = () => true): Promise<boolean | undefined> {
  const callStore = useCallStore();
  if (!stillCurrent() || !ownsLiveCall(call) || (call.peerConn && "getUserMediaForCall" in call.peerConn)) return;
  try {
    const feed = call.localUsermediaFeed;
    const missingMicrophone = feed && !feed.stream.getAudioTracks().some(track => track.readyState !== "ended");
    if (requestedMute) cancelRecapture(call);
    if (missingMicrophone && !requestedMute && feed.stream.getAudioTracks().length) {
      const restored = await recapture(call, true, stillCurrent);
      if (!stillCurrent() || !ownsLiveCall(call)) return;
      if (restored) bindWebMicrophone(call);
      return !restored;
    }
    if (missingMicrophone && requestedMute) {
      // The SDK treats an empty feed as muted and can refuse to set mute when
      // enumeration is empty. Remember the button press on the actual feed.
      // replaceTrack can already expose the new sender while the feed
      // still holds the old track. Silence both before any rollback.
      for (const old of feed.stream.getAudioTracks()) old.enabled = false;
      const track = microphoneSender(call)?.track;
      if (track) track.enabled = false;
      feed.setAudioVideoMuted(true, null);
      callStore.audioMuted = true;
      notifyMicrophoneState(call);
      return true;
    }
    let actualMuted = await call.setMicrophoneMuted(requestedMute);
    if (!stillCurrent() || !ownsLiveCall(call)) return;
    // With no track the SDK first acquires one. The explicit feed mute can
    // still be set after that upgrade; now apply the unmute to that track.
    if (missingMicrophone && !requestedMute && actualMuted && feed.stream.getAudioTracks().some(track => track.readyState !== "ended")) {
      actualMuted = await call.setMicrophoneMuted(false);
    }
    if (!stillCurrent() || !ownsLiveCall(call)) return;
    callStore.audioMuted = actualMuted;
    return actualMuted;
  } catch (e) {
    console.error("[call-service] toggleMute error:", e);
  }
}

async function applyCameraMute(call: MatrixCall, muted: boolean, restoreDevice: boolean) {
  if (!ownsLiveCall(call)) return;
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
    if (!ownsLiveCall(call)) return;
    actualMuted = call.isLocalVideoMuted();
  }
  if (!ownsLiveCall(call)) return;

  const callStore = useCallStore();
  watchMicrophone(call);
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
  return ownsLiveCall(call) ? actualMuted : undefined;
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

// A saved-device restore and a manual selection can target the same sender.
export async function setAudioDevice(deviceId: string) {
  const call = useCallStore().matrixCall as MatrixCall | null;
  if (!call) return false;
  cancelRecapture(call);
  return queueMicrophoneChange(call, () => replaceMicrophone(call, deviceId));
}

async function replaceMicrophone(call: MatrixCall, deviceId: string) {
  const pc = call.peerConn;
  if (!pc || !ownsLiveCall(call) || "getUserMediaForCall" in pc) return false;
  let adopted = false;
  let unadopted: MediaStreamTrack | undefined;
  try {
    const capture = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
    const [track] = capture.getAudioTracks();
    if (!track) {
      capture.getTracks().forEach(t => t.stop());
      console.warn("[call-service] setAudioDevice: no audio track obtained");
      return false;
    }
    unadopted = track;
    const stream = call.localUsermediaStream;
    if (!ownsLiveCall(call) || !stream) return false;
    const sender = microphoneSender(call);
    if (!sender) return false;

    // Keep the new sender silent until it belongs to the feed. With no audio
    // tracks the SDK reports muted even when the user has left the mic on.
    const [beforeReplacement] = stream.getAudioTracks();
    track.enabled = false;
    await sender.replaceTrack(track);
    if (!ownsLiveCall(call) || call.localUsermediaStream !== stream) return false;
    const [oldTrack] = stream.getAudioTracks();
    if (oldTrack && oldTrack !== beforeReplacement) {
      // A concurrent SDK camera upgrade installed its own microphone in this
      // very stream. Do not stop it or leave the sender carrying our capture.
      if (sender.track === track) await sender.replaceTrack(oldTrack);
      return false;
    }
    stream.addTrack(track);
    if (oldTrack) {
      stream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    unadopted = undefined;
    track.enabled = !muteRequest(call) && !call.isMicrophoneMuted() && !call.isRemoteOnHold();
    adopted = true;
    updateFeeds(call);
    bindWebMicrophone(call);
    watchMicrophone(call);
    if (!oldTrack && !call.isMicrophoneMuted()) notifyMicrophoneState(call);
    const mediaHandler = getClient()?.getMediaHandler?.();
    mediaHandler?.restoreMediaSettings?.(deviceId, localStorage.getItem("bastyon_call_video_device") ?? "");
  } catch (e) {
    console.error("[call-service] setAudioDevice error:", e);
  } finally {
    unadopted?.stop();
  }
  return adopted;
}

/**
 * Switch video input device mid-call.
 *
 * Same bypass as setAudioDevice — uses {exact} constraint directly.
 */
export async function setVideoDevice(deviceId: string) {
  const call = useCallStore().matrixCall as MatrixCall | null;
  const pc = call?.peerConn;
  if (!call || !pc || !ownsLiveCall(call)) return;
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
    if (!ownsLiveCall(call) || !localStream) return;

    track.enabled = !call.isLocalVideoMuted();
    const sender = pc.getSenders().find(candidate => candidate.track?.kind === "video");
    if (sender) await sender.replaceTrack(track);
    else console.warn("[call-service] No video sender found on peer connection");
    if (!ownsLiveCall(call)) return;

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
