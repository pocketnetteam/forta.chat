import { IOSCallAudio } from "@/shared/lib/native-calls/native-call-bridge.ios";

type MicrophoneTrack = Pick<MediaStreamTrack, "readyState" | "enabled" | "muted">;

interface CaptureStream { getAudioTracks(): MicrophoneTrack[] }

interface CaptureCall {
  state: string;
  localUsermediaStream?: CaptureStream;
}

// On iOS 17.3 the host interruption and the WebKit capture resolve in adjacent
// tasks. Allow the SDK to observe capture and iOS to report a genuine mute.
const HANDOFF_MS = 250;
const firstCaptures = new WeakMap<CaptureCall, { track: MicrophoneTrack; at: number }>();
const checked = new WeakSet<CaptureCall>();

export function noteOutgoingMicrophone(call: CaptureCall, stream: CaptureStream): void {
  if (firstCaptures.has(call)) return;
  const track = stream.getAudioTracks()[0];
  if (track) firstCaptures.set(call, { track, at: performance.now() });
}

async function readIOSMicrophoneStatus(): Promise<{ active: boolean } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      IOSCallAudio.checkMicrophoneHandoff(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), HANDOFF_MS); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function confirmInitialMicrophone(call: CaptureCall, isCurrent: () => boolean): Promise<boolean> {
  if (checked.has(call)) return false;
  checked.add(call);
  const began = performance.now();
  const first = firstCaptures.get(call);
  if (first ? began - first.at > HANDOFF_MS : call.state !== "wait_local_media") return false;

  await new Promise<void>(resolve => setTimeout(resolve, HANDOFF_MS));
  const feed = firstCaptures.get(call);
  if (!isCurrent() || !feed || Math.abs(feed.at - began) > HANDOFF_MS) return false;
  const healthy = () => {
    // Crypto and TURN lookup can delay feed publication after successful capture.
    const stream = call.localUsermediaStream;
    const stillOwned = stream ? stream.getAudioTracks()[0] === feed.track : call.state === "wait_local_media";
    return stillOwned && feed.track.readyState === "live" && feed.track.enabled && !feed.track.muted;
  };
  return healthy() && (await readIOSMicrophoneStatus())?.active === true && isCurrent() && healthy();
}
