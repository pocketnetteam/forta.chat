import { CallEvent, type MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { CallFeedEvent } from "matrix-js-sdk-bastyon/lib/webrtc/callFeed";
import { useCallStore } from "@/entities/call";
import { NativeWebRTC } from "@/shared/lib/native-webrtc";
import { confirmedEndedMute, confirmUnmute, muteRequest, recordMute } from "./microphone-recapture";
import { isAndroid } from "@/shared/lib/platform";

interface Binding {
  peer: RTCPeerConnection;
  ready: Promise<boolean>;
  pending?: Promise<void>;
}
const bindings = new WeakMap<MatrixCall, Binding>();
const lastRequest = new WeakMap<MatrixCall, number>();

function owns(call: MatrixCall, peer: RTCPeerConnection) {
  return useCallStore().matrixCall === call && call.state !== "ended" && call.peerConn === peer;
}

function liveSenderTrack(call: MatrixCall) {
  const local = call.localUsermediaStream?.getAudioTracks();
  const sender = call.peerConn?.getSenders().find(s => s.track && local?.includes(s.track));
  return sender?.track?.readyState === "live" ? sender.track : undefined;
}

function readMute(call: MatrixCall, track = liveSenderTrack(call)): boolean | null {
  if (!track) return null;
  const muted = !track.enabled;
  return call.isMicrophoneMuted() === muted ? muted : null;
}

export function bindWebMicrophone(call: MatrixCall) {
  const peer = call.peerConn;
  if (!isAndroid || !peer || "getUserMediaForCall" in peer || !owns(call, peer)) return;
  if (bindings.get(call)?.peer === peer || !call.localUsermediaFeed) return;
  const track = liveSenderTrack(call);
  const muted = track ? readMute(call, track) : null;
  if (muted === null) {
    console.warn("[call-service] WebView microphone binding deferred:", track
      ? "SDK mute differs from the outgoing track" : "no live microphone sender");
    return;
  }
  const binding: Binding = {
    peer,
    ready: NativeWebRTC.bindWebMicrophoneCall({ callId: call.callId, muted }).then(() => true).catch(error => {
      if (bindings.get(call) === binding) bindings.delete(call);
      console.warn("[call-service] WebView microphone binding unavailable:", error);
      return false;
    }),
  };
  bindings.set(call, binding);
}

type ChangeMute = (call: MatrixCall, muted: boolean, stillCurrent?: () => boolean) => Promise<boolean | undefined>;

// The SDK changes the feed flag and real track synchronously before waiting
// for Matrix metadata delivery. Only this same live track's confirmed change
// releases the next command early. Capture upgrades still await the SDK.
async function applyUntilLocalChange(call: MatrixCall, binding: Binding, muted: boolean, apply: ChangeMute) {
  let active = true;
  const current = () => active && owns(call, binding.peer);
  const feed = call.localUsermediaFeed;
  const track = liveSenderTrack(call);
  if (!feed?.on || !track || readMute(call) !== !muted) return apply(call, muted, current);
  let complete!: (result: boolean | undefined) => void;
  const observed = new Promise<boolean | undefined>(resolve => { complete = resolve; });
  const changed = (audioMuted: boolean) => {
    if (audioMuted !== muted) return;
    queueMicrotask(() => {
      if (current() && call.localUsermediaFeed === feed && liveSenderTrack(call) === track && readMute(call) === muted) complete(muted);
    });
  };
  const ended = () => complete(undefined);
  feed.on(CallFeedEvent.MuteStateChanged, changed);
  call.on(CallEvent.Hangup, ended);
  try {
    return await Promise.race([apply(call, muted, current), observed]);
  } finally {
    active = false;
    feed.off(CallFeedEvent.MuteStateChanged, changed);
    call.off(CallEvent.Hangup, ended);
  }
}

async function startRequest(call: MatrixCall, binding: Binding, requestId: number) {
  if (!await binding.ready || lastRequest.get(call) !== requestId || !owns(call, binding.peer)) return false;
  try {
    const reply = await NativeWebRTC.startWebMicrophoneRequest({ callId: call.callId, requestId });
    return reply?.started === true && lastRequest.get(call) === requestId;
  } catch (error) {
    console.warn("[call-service] WebView microphone request did not start:", error);
    return false;
  }
}

export async function changeWebMicrophone(
  call: MatrixCall, muted: boolean, apply: ChangeMute, requestId = 0,
) {
  const binding = bindings.get(call);
  if (!binding || !owns(call, binding.peer)) {
    if (requestId !== 0) return;
    const peer = call.peerConn;
    // As on a bound peer, a stale SDK mute bit must not turn a tap on a
    // transmitting microphone into an unmute. A missing sender can still be
    // reacquired by the SDK on an explicit unmute.
    const target = isAndroid && liveSenderTrack(call)?.enabled ? true : muted;
    if (target) recordMute(call);
    const request = muteRequest(call);
    if (await apply(call, target) === false && !target) confirmUnmute(call, request);
    // A local toggle can restore the sender or resolve an SDK/track mismatch
    // without producing another FeedsChanged event.
    if (isAndroid && peer && owns(call, peer)) bindWebMicrophone(call);
    return;
  }
  const afterRequestId = lastRequest.get(call) ?? 0;
  if (requestId > 0) {
    if (requestId <= afterRequestId) return;
    lastRequest.set(call, requestId);
  }
  if (muted) recordMute(call);
  const request = muteRequest(call);
  const run = async () => {
    if (requestId > 0 && (!await startRequest(call, binding, requestId) || lastRequest.get(call) !== requestId)) return;
    if (!owns(call, binding.peer)) return;
    if (!muted && request !== muteRequest(call)) return;
    const before = readMute(call);
    const retry = before === null && confirmedEndedMute(call);
    const target = requestId === 0 && before === null && !retry ? true : muted;
    let result: boolean | undefined;
    if (target && !muted) recordMute(call);
    if (before === target) result = before;
    else if (target || before !== null || retry) result = await applyUntilLocalChange(call, binding, target, apply);
    if (!owns(call, binding.peer)) return;
    // Only the sole, disabled, definitively ended sender can attest to
    // privacy without a live track. Unknown/mismatched senders stay null.
    const actual = confirmedEndedMute(call) ? true : readMute(call);
    if (!target && actual === false && result === false) confirmUnmute(call, request);
    // With no verified privacy the Vue button must still offer mute, just
    // like the native screen. A stale SDK mute bit must never offer unmute.
    useCallStore().audioMuted = actual === true;
    const failed = result !== target || actual !== target;
    // A slow Android UI must never hold the next local WebView mute behind
    // a pending bind/ack. Native validates the owner and command generation.
    void binding.ready.then(bound => {
      if (!bound || !owns(call, binding.peer)) return;
      return NativeWebRTC.confirmWebMicrophoneState({
        callId: call.callId, requestId, muted: actual,
        ...(failed ? { failed: true } : {}), ...(requestId === 0 ? { afterRequestId } : {}),
      });
    }).catch(error => console.warn("[call-service] WebView microphone acknowledgement failed:", error));
  };
  const change = binding.pending ? binding.pending.then(run) : run();
  binding.pending = change;
  try {
    await change;
  } finally {
    if (binding.pending === change) binding.pending = undefined;
  }
}

export function requestWebMicrophone(
  data: { callId: string; requestId: number; muted: boolean }, apply: ChangeMute,
) {
  const call = useCallStore().matrixCall as MatrixCall | null;
  if (!call || call.callId !== data.callId || typeof data.muted !== "boolean" ||
    !Number.isSafeInteger(data.requestId) || data.requestId <= 0) return;
  return changeWebMicrophone(call, data.muted, apply, data.requestId);
}
