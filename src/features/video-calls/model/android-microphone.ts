import type { MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { useCallStore } from "@/entities/call";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";

interface NativeMicrophonePeer extends RTCPeerConnection {
  getMicrophoneMutedForCall(callId: string): Promise<boolean>;
  setMicrophoneMutedForCall(callId: string, muted: boolean): Promise<boolean>;
}

// A native screen change or resume can request a read while a WebView button
// press is crossing the bridge. Apply both in order to the same call only.
const microphoneCommands = new WeakMap<MatrixCall, Promise<void>>();

async function applyHardwareState(call: MatrixCall, requestedMute?: boolean) {
  const store = useCallStore();
  const peer = call.peerConn as NativeMicrophonePeer | undefined;
  const ownsPeer = () => store.matrixCall === call && call.state !== "ended" && call.peerConn === peer;
  if (!peer || !ownsPeer()) return;
  try {
    if (requestedMute === false && call.isRemoteOnHold()) return;
    const muted = requestedMute === undefined
      ? await peer.getMicrophoneMutedForCall(call.callId)
      : await peer.setMicrophoneMutedForCall(call.callId, requestedMute);
    if (!ownsPeer()) return;
    if (typeof muted !== "boolean") throw new Error("Missing native microphone acknowledgement");
    const feed = call.localUsermediaFeed;
    const changed = store.audioMuted !== muted || (feed && feed.isAudioMuted() !== muted);
    store.audioMuted = muted;
    if (!feed || !changed) return;
    feed.setAudioVideoMuted(muted, null);
    for (const track of feed.stream.getAudioTracks()) track.enabled = !muted && !call.isRemoteOnHold();
    void call.sendMetadataUpdate().catch(e => console.warn("[call-service] microphone metadata update failed:", e));
  } catch (e) {
    if (!ownsPeer()) return;
    console.warn("[call-service] could not confirm the native microphone state:", e);
    if (requestedMute !== undefined) useToast().toast(tRaw("call.error.microphoneControl"), "error");
  }
}

export async function syncAndroidMicrophone(call: MatrixCall, requestedMute?: boolean) {
  if (!call.peerConn || !("getUserMediaForCall" in call.peerConn)) return;
  const previous = microphoneCommands.get(call);
  const apply = () => applyHardwareState(call, requestedMute);
  const command = previous ? previous.then(apply) : apply();
  microphoneCommands.set(call, command);
  try {
    await command;
  } finally {
    if (microphoneCommands.get(call) === command) microphoneCommands.delete(call);
  }
}
