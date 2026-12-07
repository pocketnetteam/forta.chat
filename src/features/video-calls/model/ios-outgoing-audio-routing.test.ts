// @vitest-environment happy-dom
import { shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeRemotePlayout, startIOSOutgoingRouting, forgetIOSOutgoingRouting, prepareIOSOutgoingRouting, ownsIOSOutgoingRouting, observePassiveCameraRoute, interruptedPlayoutGeneration } from "./ios-outgoing-audio-routing";

const { check, cancel } = vi.hoisted(() => ({ check: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/shared/lib/native-calls/native-call-bridge.ios", () => ({
  IOSCallAudio: { beginOutgoingRouting: check, cancelOutgoingRouting: cancel },
}));

function playback() {
  const track = { readyState: "live", muted: false, enabled: true };
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  const call = { callId: "outgoing", state: "connecting", remoteUsermediaStream: stream };
  const element = document.createElement("video");
  Object.defineProperties(element, {
    srcObject: { writable: true, value: stream },
    currentTime: { writable: true, value: 25422 },
    paused: { writable: true, value: false },
  });
  document.body.appendChild(element);
  const start = vi.fn();
  const owns = vi.fn(() => true);
  const request = () => startIOSOutgoingRouting(call, start, owns);
  const playing = () => observeRemotePlayout(call, element, "playing");
  const tick = (delta: number) => {
    element.currentTime += delta;
    observeRemotePlayout(call, element, "timeupdate");
  };
  return { track, stream, call, element, start, owns, request, playing, tick };
}

describe("iOS outgoing audio routing", () => {
  beforeEach(() => { check.mockReset().mockResolvedValue({ deferred: true }); });
  afterEach(() => document.body.replaceChildren());

  it("watches for an external system call before media, crypto or TURN complete", async () => {
    const p = playback();
    prepareIOSOutgoingRouting(p.call, "voice");
    const [{ generation }] = check.mock.lastCall!;
    expect(check).toHaveBeenLastCalledWith({ generation, callType: "voice", callId: p.call.callId });
    expect(ownsIOSOutgoingRouting(p.call, generation)).toBe(true);
    expect(p.start).not.toHaveBeenCalled();
    await p.request();
    expect(check).toHaveBeenLastCalledWith({ generation, callType: "voice", callId: p.call.callId, placed: true });
    forgetIOSOutgoingRouting(p.call);
    expect(cancel).toHaveBeenLastCalledWith({ generation });
    expect(ownsIOSOutgoingRouting(p.call, generation)).toBe(false);
    await p.request();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('immediately retires the native capture observer when sign-out directly clears the Pinia owner', () => {
    const p = playback(); const slot = shallowRef<typeof p.call | null>(p.call);
    prepareIOSOutgoingRouting(p.call, 'voice', () => slot.value);
    const { generation } = check.mock.lastCall![0];
    slot.value = null;
    expect(ownsIOSOutgoingRouting(p.call, generation)).toBe(false);
    expect(cancel).toHaveBeenLastCalledWith({ generation });
    slot.value = p.call;
    expect(ownsIOSOutgoingRouting(p.call, generation)).toBe(false);
  });

  it("waits for the remote audio clock to move after playing and routes exactly once", async () => {
    const p = playback();
    await p.request();
    p.tick(0.5);
    p.playing();
    p.tick(0);
    expect(p.start).not.toHaveBeenCalled();
    p.track.muted = true; // Listening to a silent peer still advances playout.
    p.tick(0.243);
    p.tick(1);
    expect(p.start).toHaveBeenCalledOnce();
  });

  it("does not mistake clock drift before the first timeupdate for confirmed playback", async () => {
    const p = playback();
    p.playing();
    p.element.currentTime += 0.02;
    await p.request();
    expect(p.start).not.toHaveBeenCalled();
    p.tick(0.25);
    expect(p.start).toHaveBeenCalledOnce();
  });

  it("remembers progress if the store finishes placing after the element started playing", async () => {
    const p = playback();
    p.playing();
    p.tick(0.4);
    await p.request();
    expect(p.start).toHaveBeenCalledOnce();
  });

  it.each(["other version or background", "old native binary"])("routes as before for %s", async reason => {
    if (reason === "old native binary") check.mockRejectedValue(new Error("UNIMPLEMENTED"));
    else check.mockResolvedValue({ deferred: false });
    const p = playback();
    await p.request();
    expect(p.start).toHaveBeenCalledOnce();
  });

  it.each(["ended", "replaced call", "changed stream", "detached sink", "muted sink", "ended track"])("rejects stale progress after %s", async reason => {
    const p = playback();
    await p.request();
    p.playing();
    if (reason === "ended") p.call.state = "ended";
    if (reason === "replaced call") p.owns.mockReturnValue(false);
    if (reason === "changed stream") p.call.remoteUsermediaStream = playback().stream;
    if (reason === "detached sink") p.element.remove();
    if (reason === "muted sink") p.element.muted = true;
    if (reason === "ended track") p.track.readyState = "ended";
    p.tick(0.4);
    expect(p.start).not.toHaveBeenCalled();
  });

  it('only a paused previously sounding sink of the handoff owner can corroborate an interruption', async () => {
    const p = playback(); await p.request(); p.playing(); p.tick(0.25);
    Object.assign(p.element, { paused: true });
    const generation = check.mock.lastCall![0].generation;
    expect(interruptedPlayoutGeneration(p.call)).toBeUndefined();
    observePassiveCameraRoute(p.call, generation);
    expect(interruptedPlayoutGeneration(p.call)).toBe(generation);
    p.element.muted = true; expect(interruptedPlayoutGeneration(p.call)).toBeUndefined();
    p.element.muted = false; p.element.remove(); expect(interruptedPlayoutGeneration(p.call)).toBeUndefined();
    document.body.appendChild(p.element); p.call.remoteUsermediaStream = playback().stream;
    expect(interruptedPlayoutGeneration(p.call)).toBeUndefined();
    p.call.remoteUsermediaStream = p.stream; forgetIOSOutgoingRouting(p.call);
    expect(interruptedPlayoutGeneration(p.call)).toBeUndefined();
  });

  it("cannot activate a torn down call when a native policy query returns late", async () => {
    let finish!: (value: { deferred: boolean }) => void;
    check.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const p = playback();
    const requested = p.request();
    forgetIOSOutgoingRouting(p.call);
    finish({ deferred: false });
    await requested;
    p.playing();
    p.tick(1);
    expect(p.start).not.toHaveBeenCalled();
  });
});
