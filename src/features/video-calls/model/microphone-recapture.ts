import type { MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { useCallStore } from "@/entities/call";

const watches = new WeakMap<MatrixCall, { track: MediaStreamTrack; resume: () => void; detach: () => void }>();
// A mute must also fence off attempts that have not started yet. The SDK
// enumerates devices asynchronously before updating the feed, even on mute.
const muteRequests = new WeakMap<MatrixCall, object>();

export function recordMute(call: MatrixCall) {
  muteRequests.set(call, {});
  cancelRecapture(call);
}

export function muteRequest(call: MatrixCall) {
  return muteRequests.get(call);
}

export function confirmUnmute(call: MatrixCall, request: object | undefined) {
  if (muteRequest(call) === request) muteRequests.delete(call);
}

const attempts = new WeakMap<MatrixCall, object>();
const changes = new WeakMap<MatrixCall, Promise<boolean>>();

export async function queueMicrophoneChange(call: MatrixCall, apply: () => Promise<boolean>) {
  const previous = changes.get(call);
  const change = previous ? previous.then(apply, apply) : apply();
  changes.set(call, change);
  try {
    return await change;
  } finally {
    if (changes.get(call) === change) changes.delete(call);
  }
}

export function cancelRecapture(call: MatrixCall) {
  attempts.delete(call);
}

export function unwatchMicrophone(call: MatrixCall) {
  cancelRecapture(call);
  watches.get(call)?.detach();
  watches.delete(call);
}

function source(call: MatrixCall) {
  const peer = call.peerConn;
  const feed = call.localUsermediaFeed;
  const stream = call.localUsermediaStream;
  if (!peer || "getUserMediaForCall" in peer || !stream || feed?.stream !== stream) return;
  const [track, extra] = stream.getAudioTracks();
  if (!track || extra || call.localScreensharingStream?.getAudioTracks().includes(track)) return;
  const sender = peer.getSenders().find(s => s.track === track);
  if (sender) return { peer, feed, stream, track, sender };
}

// replaceTrack may update sender.track before the promise resolves. Only
// attest to mute for our own silent replacement, never an unknown sender.
const swapping = new WeakMap<MatrixCall, { mic: Source; next: MediaStreamTrack }>();

export function confirmedEndedMute(call: MatrixCall) {
  const pending = swapping.get(call);
  const knownSilentSwap = pending && !pending.next.enabled &&
    pending.mic.sender.track === pending.next && stillOwned(call, pending.mic);
  const mic = knownSilentSwap ? pending.mic : source(call);
  return !!mic && mic.track.readyState === "ended" && !mic.track.enabled && call.isMicrophoneMuted() &&
    !mic.peer.getSenders().some(s => s !== mic.sender && s.track?.kind === "audio");
}

export function watchMicrophone(call: MatrixCall) {
  const previous = watches.get(call);
  // A replacement may itself end before ICE resumes. Keep observing an
  // established call, but never start capture until connected.
  if (!activeTransport(call) || (!previous && call.state !== "connected") || useCallStore().matrixCall !== call) return;
  const mic = source(call);
  if (!mic) return;
  if (previous?.track === mic.track) return previous.resume();
  unwatchMicrophone(call);
  const { track } = mic;
  if (track.readyState !== "live" || !track.addEventListener) return;
  const deviceId = track.getSettings?.().deviceId;
  // ICE may disconnect before the one-shot ended event. Wait until the
  // same call owns the track again, then resolve the current sender.
  let deferred = false;
  const resume = () => {
    if (!deferred || call.state !== "connected" || useCallStore().matrixCall !== call) return;
    const current = source(call);
    if (!current || current.track !== track) return;
    deferred = false;
    if (muteRequest(call)) {
      track.enabled = false;
      if (!call.isMicrophoneMuted()) publish(call, current, true);
      return;
    }
    void recapture(call, false, () => true, deviceId);
  };
  const ended = () => {
    deferred = track.readyState === "ended";
    resume();
  };
  track.addEventListener("ended", ended, { once: true });
  watches.set(call, { track, resume, detach: () => track.removeEventListener("ended", ended) });
}

type Source = NonNullable<ReturnType<typeof source>>;

// An already-started replacement can cross an ICE restart on the same
// connection. Keep checking the media identities and the latest mute.
function activeTransport(call: MatrixCall) {
  return call.state === "connected" || call.state === "connecting";
}

function stillOwned(call: MatrixCall, mic: Source) {
  return useCallStore().matrixCall === call && activeTransport(call) &&
    call.peerConn === mic.peer && call.localUsermediaFeed === mic.feed &&
    call.localUsermediaStream === mic.stream && mic.peer.getSenders().includes(mic.sender) &&
    mic.stream.getAudioTracks().length === 1 && mic.stream.getAudioTracks()[0] === mic.track;
}

// An ended track still counts as present for MatrixCall.setMicrophoneMuted.
// Never restart for silence, temporary OS mute, or a disconnected transport.
export async function recapture(call: MatrixCall, explicit: boolean, current: () => boolean, originalId?: string) {
  const mic = source(call);
  if (!mic || call.state !== "connected" || mic.track.readyState !== "ended") return false;
  const token = {};
  attempts.set(call, token);
  const ownsAttempt = () => attempts.get(call) === token && current() && stillOwned(call, mic);
  const valid = () => ownsAttempt() &&
    !call.isRemoteOnHold() && !call.isLocalOnHold?.() &&
    (explicit || (!muteRequest(call) && mic.track.enabled && !useCallStore().audioMuted && !call.isMicrophoneMuted()));
  try {
    const id = originalId || mic.track.getSettings?.().deviceId;
    if (!valid()) return false;
    const success = await queueMicrophoneChange(call, async () => {
      if (!valid() || mic.sender.track !== mic.track || (!explicit && !id)) return false;
      return install(call, mic, id, valid);
    });
    if (!success && ownsAttempt() && mic.sender.track === mic.track) {
      mic.track.enabled = false;
      publish(call, mic, true);
    }
    return success;
  } finally {
    if (attempts.get(call) === token) cancelRecapture(call);
  }
}

function publish(call: MatrixCall, mic: Source, muted: boolean) {
  mic.feed.setAudioVideoMuted(muted, null);
  useCallStore().audioMuted = muted;
  void call.sendMetadataUpdate().catch(error => console.warn("[call-service] microphone metadata failed:", error));
}

async function install(call: MatrixCall, mic: Source, id: string | undefined, valid: () => boolean) {
  let capture: MediaStream | undefined;
  try {
    capture = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true });
    const [next] = capture.getAudioTracks();
    if (!next) return false;
    next.enabled = false;
    if (!valid() || mic.sender.track !== mic.track || next.readyState !== "live") return false;
    swapping.set(call, { mic, next });
    await mic.sender.replaceTrack(next);
    if (!valid() || mic.sender.track !== next || next.readyState !== "live") {
      const [latest] = mic.stream.getAudioTracks();
      if (activeTransport(call) && useCallStore().matrixCall === call &&
        call.peerConn === mic.peer && call.localUsermediaStream === mic.stream &&
        mic.sender.track === next && latest) {
        // WebKit can transmit a stopped source again when reattached.
        if (latest.readyState === "ended" || muteRequest(call) || call.isMicrophoneMuted()) latest.enabled = false;
        await mic.sender.replaceTrack(latest);
      }
      return false;
    }
    mic.stream.addTrack(next);
    mic.stream.removeTrack(mic.track);
    capture = undefined;
    publish(call, mic, false);
    next.enabled = !call.isMicrophoneMuted() && !call.isRemoteOnHold();
    watchMicrophone(call);
    return true;
  } catch (error) {
    console.warn("[call-service] microphone recovery failed:", error);
    return false;
  } finally {
    swapping.delete(call);
    capture?.getTracks().forEach(t => t.stop());
  }
}
