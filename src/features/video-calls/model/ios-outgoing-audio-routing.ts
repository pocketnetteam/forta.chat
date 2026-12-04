import { watch } from "vue";
import { IOSCallAudio } from "@/shared/lib/native-calls/native-call-bridge.ios";

interface PlayoutCall { callId: string; state: string; remoteUsermediaStream?: MediaStream }
interface Playout {
  element: HTMLMediaElement;
  stream: MediaStream;
  track: MediaStreamTrack;
  initialTime: number;
  progressed: boolean;
}
interface Routing {
  generation?: number;
  requested?: boolean;
  started?: boolean;
  cameraHandoff?: boolean;
  stopWatchingOwner?: () => void;
  playout?: Playout;
  onProgress?: () => void;
}

const routes = new WeakMap<PlayoutCall, Routing>();
let nextGeneration = Date.now();
const retired = new WeakSet<PlayoutCall>();

function routeFor(call: PlayoutCall): Routing {
  let route = routes.get(call);
  if (!route) {
    route = {};
    routes.set(call, route);
  }
  return route;
}

function hasProgress(call: PlayoutCall, playout?: Playout): boolean {
  if (!playout) return false;
  const { element, stream, track, initialTime } = playout;
  return call.remoteUsermediaStream === stream && element.srcObject === stream
    && element.isConnected && !element.muted && !element.paused
    && stream.getAudioTracks()[0] === track && track.readyState === "live"
    && element.currentTime > initialTime;
}

export function observeRemotePlayout(call: PlayoutCall, element: HTMLMediaElement, event: string): void {
  if (call.state === "ended" || retired.has(call)) return;
  const route = routeFor(call);
  if (event === "playing") {
    const stream = call.remoteUsermediaStream;
    const track = stream?.getAudioTracks()[0];
    if (stream && track && element.srcObject === stream) {
      route.playout = { element, stream, track, initialTime: element.currentTime, progressed: false };
    }
  } else if (event === "timeupdate" && !route.playout?.progressed && route.playout?.element === element && hasProgress(call, route.playout)) {
    route.playout.progressed = true;
    route.onProgress?.();
  }
}

export function observePassiveCameraRoute(call: PlayoutCall, generation: number): void {
  const route = routes.get(call);
  if (route?.generation === generation) route.cameraHandoff = true;
}

export function interruptedPlayoutGeneration(call: PlayoutCall): number | undefined {
  const route = routes.get(call);
  if (!route?.cameraHandoff || !route.playout?.progressed || call.state === "ended") return;
  const { element, stream, track } = route.playout;
  if (call.remoteUsermediaStream === stream && element.srcObject === stream && element.isConnected
    && element.paused && !element.muted && element.volume > 0 && stream.getAudioTracks()[0] === track && track.readyState === "live") {
    return route.generation;
  }
}

export function forgetIOSOutgoingRouting(call: PlayoutCall): void {
  const route = routes.get(call);
  route?.stopWatchingOwner?.();
  const generation = route?.generation;
  if (generation !== undefined) retired.add(call);
  routes.delete(call);
  if (generation !== undefined) void IOSCallAudio.cancelOutgoingRouting({ generation }).catch(() => {});
}

export function ownsIOSOutgoingRouting(call: PlayoutCall, generation: number): boolean {
  return routes.get(call)?.generation === generation;
}

export function prepareIOSOutgoingRouting(call: PlayoutCall, callType: string, currentOwner?: () => unknown): void {
  retired.delete(call);
  const route = routeFor(call);
  if (route.generation !== undefined) return;
  route.generation = ++nextGeneration;
  if (currentOwner) {
    // Account teardown can clear the Pinia slot without dispatching an SDK hangup.
    route.stopWatchingOwner = watch(currentOwner, owner => {
      if (owner !== call) forgetIOSOutgoingRouting(call);
    }, { flush: "sync" });
  }
  void IOSCallAudio.beginOutgoingRouting({ generation: route.generation, callId: call.callId, callType }).catch(() => {});
}

export async function startIOSOutgoingRouting(
  call: PlayoutCall, start: (generation?: number) => void, owns: () => boolean, callType = "voice",
): Promise<void> {
  if (!owns() || call.state === "ended" || retired.has(call)) return;
  const route = routeFor(call);
  if (route.requested) return;
  route.requested = true;
  route.generation ??= ++nextGeneration;
  const launch = () => {
    if (routes.get(call) !== route || route.started || call.state === "ended" || !owns()) return;
    route.started = true;
    route.onProgress = undefined;
    start(route.generation);
  };
  // Register before reading policy so native can observe a system call during
  // ringing, including one already present when this bridge request arrives.
  let deferred = false;
  try {
    ({ deferred } = await IOSCallAudio.beginOutgoingRouting({ generation: route.generation, callId: call.callId, callType, placed: true }));
  } catch {
    // Older native bundles do not provide the per-call gate.
    route.generation = undefined;
  }
  if (routes.get(call) !== route || !owns() || call.state === "ended") return;
  if (!deferred) { launch(); return; }
  // The host can interrupt its own remote audio on iOS 17.3. The first
  // 'playing' precedes actual output. Wait for this sink's media clock.
  route.onProgress = launch;
  if (route.playout?.progressed && hasProgress(call, route.playout)) launch();
}
