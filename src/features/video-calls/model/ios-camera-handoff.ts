import type { MatrixCall } from 'matrix-js-sdk-bastyon/lib/webrtc/call';

// The XR delivered its host interruption 450–560 ms after WK acquired the camera.
// Time bounds a fresh SDK receipt; native separately observes the WK transition.
const CAPTURE_RECEIPT_MS = 1000;
interface Adoption {
  video: MediaStreamTrack;
  mic: MediaStreamTrack;
  peer: RTCPeerConnection;
  audioSender: RTCRtpSender;
  videoSender: RTCRtpSender;
  at: number;
}
const commands = new WeakMap<MatrixCall, { adoption?: Adoption }>();

export function beginCameraCommand(call: MatrixCall) {
  const command: { adoption?: Adoption } = {};
  commands.set(call, command);
  return (video: MediaStreamTrack, mic: MediaStreamTrack) => {
    const peer = call.peerConn;
    const senders = peer?.getSenders();
    const audioSender = senders?.find(sender => sender.track === mic);
    const videoSender = senders?.find(sender => sender.track === video);
    if (peer && audioSender && videoSender) command.adoption = { video, mic, peer, audioSender, videoSender, at: performance.now() };
  };
}

export function expectsMicrophone(call: MatrixCall): boolean {
  return call.state !== 'ended' && !call.isMicrophoneMuted() && !call.isRemoteOnHold() && !call.isLocalOnHold();
}

export function expectsCamera(call: MatrixCall): boolean {
  const video = call.localUsermediaStream?.getVideoTracks()[0];
  return !call.isLocalVideoMuted() && video?.enabled === true && video.readyState === 'live';
}

function ownsTracks(call: MatrixCall, { mic, video, peer, audioSender, videoSender }: Adoption): boolean {
  const senders = call.peerConn?.getSenders();
  const feed = call.localUsermediaStream;
  return call.state === 'connected' && call.peerConn === peer && expectsMicrophone(call) && audioSender.track === mic && videoSender.track === video
    && !!senders?.includes(audioSender) && senders.includes(videoSender)
    && [mic, video].every(t => t.readyState === 'live' && t.enabled && !t.muted)
    && feed?.getAudioTracks()[0] === mic && feed.getVideoTracks()[0] === video;
}

export async function confirmFreshCamera(call: MatrixCall, isCurrent: () => boolean, check: () => Promise<boolean>) {
  const command = commands.get(call);
  const adoption = command?.adoption;
  if (!command || !adoption || performance.now() - adoption.at > CAPTURE_RECEIPT_MS) return false;
  // Consumed before the bridge hop, including when a second interruption arrives.
  command.adoption = undefined;
  const valid = () => isCurrent() && commands.get(call) === command && ownsTracks(call, adoption);
  if (!valid()) return false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const confirmed = await Promise.race([check(), new Promise<boolean>(resolve => {
      timeout = setTimeout(() => resolve(false), 350);
    })]);
    return confirmed && valid();
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
