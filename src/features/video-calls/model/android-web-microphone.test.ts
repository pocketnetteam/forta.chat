// @vitest-environment happy-dom
import type { MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockCallStore, mockAddListener, mockNativeEngineEnabled, mockNativeWebRTCMethods } from "./call-service.harness";
import { wireCallEvents, unwireCallEvents } from "./call-events";
import { toggleMute } from "./call-media";

const web = {
  bind: vi.fn().mockResolvedValue(undefined), start: vi.fn().mockResolvedValue({ started: true }), confirm: vi.fn().mockResolvedValue(undefined), listen: mockAddListener,
};
mockNativeWebRTCMethods.bindWebMicrophoneCall = web.bind;
mockNativeWebRTCMethods.startWebMicrophoneRequest = web.start;
mockNativeWebRTCMethods.confirmWebMicrophoneState = web.confirm;
mockNativeEngineEnabled.mockReturnValue(false);

function setup(native = false, callId = "current") {
  const handlers = new Map<string, () => void>();
  const track = { kind: "audio", readyState: "live", enabled: true };
  const sender = { track };
  const stream = { getAudioTracks: () => [track] };
  const sdk = vi.fn(async (muted: boolean) => { track.enabled = !muted; return muted; });
  const call = {
    callId, state: "connected", on: (event: string, fn: () => void) => handlers.set(event, fn), off: vi.fn(),
    peerConn: { __callServiceDiagAttached: true, getSenders: () => [sender], ...(native ? { getUserMediaForCall: vi.fn() } : {}) },
    localUsermediaStream: stream, localUsermediaFeed: { stream }, isMicrophoneMuted: () => !track.enabled,
    isRemoteOnHold: () => false, setMicrophoneMuted: sdk,
  };
  mockCallStore.matrixCall = call;
  mockCallStore.audioMuted = false;
  wireCallEvents(call as unknown as MatrixCall, "incoming");
  handlers.get("FeedsChanged")?.();
  return { track, call, sdk, feedsChanged: () => handlers.get("FeedsChanged")?.() };
}

async function request() {
  await import("./call-engine-setup");
  const handler = web.listen.mock.calls.find(args => args[0] === "onWebMicrophoneRequest")?.[1];
  if (!handler) throw new Error("Missing Android WebView microphone listener");
  return handler as (request: {callId: string; requestId: number; muted: boolean}) => Promise<void>;
}

afterEach(() => {
  unwireCallEvents();
  mockCallStore.matrixCall = null;
  web.start.mockReset().mockResolvedValue({ started: true });
  web.bind.mockClear();
  web.confirm.mockClear();
});

describe("native-screen microphone commands for a confirmed Android WebView call", () => {
  it("binds a live browser sender and confirms the real state on both surfaces", async () => {
    const { sdk, track } = setup();
    await vi.waitFor(() => expect(web.bind).toHaveBeenCalledWith({ callId: "current", muted: false }));
    const command = await request();
    await command({ callId: "current", requestId: 1, muted: true });
    expect(sdk).toHaveBeenCalledWith(true);
    expect(track.enabled).toBe(false);
    expect(mockCallStore.audioMuted).toBe(true);
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 1, muted: true });
    await toggleMute();
    expect(track.enabled).toBe(true);
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 0, muted: false, afterRequestId: 1 });
    await command({ callId: "current", requestId: 1, muted: true });
    await command({ callId: "previous", requestId: 2, muted: true });
    expect(sdk).toHaveBeenCalledTimes(2);
  });

  it("rejects a claimed mute when the outgoing track still transmits", async () => {
    const { sdk, track } = setup();
    await vi.waitFor(() => expect(web.bind).toHaveBeenCalled());
    sdk.mockResolvedValueOnce(true);
    const command = await request();
    await command({ callId: "current", requestId: 2, muted: true });
    expect(track.enabled).toBe(true);
    expect(mockCallStore.audioMuted).toBe(false);
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 2, muted: false, failed: true });
  });

  it("ignores an acknowledgement after the call is replaced", async () => {
    const { sdk } = setup();
    await vi.waitFor(() => expect(web.bind).toHaveBeenCalled());
    const ack = Promise.withResolvers<boolean>();
    sdk.mockImplementationOnce(() => ack.promise);
    const command = await request();
    const pending = command({ callId: "current", requestId: 1, muted: true });
    await vi.waitFor(() => expect(sdk).toHaveBeenCalled());
    mockCallStore.matrixCall = null;
    ack.resolve(true);
    await pending;
    expect(web.confirm).not.toHaveBeenCalled();
  });

  it("never executes an expired unmute that waited behind a local choice", async () => {
    const { sdk, track } = setup();
    const waiting = Promise.withResolvers<boolean>();
    sdk.mockImplementationOnce(async () => { track.enabled = false; return waiting.promise; });
    const inProgress = toggleMute();
    await vi.waitFor(() => expect(sdk).toHaveBeenCalledOnce());
    const command = await request();
    const expired = command({ callId: "current", requestId: 2, muted: false });
    expect(web.start).not.toHaveBeenCalled();
    web.start.mockResolvedValueOnce({ started: false }); // Kotlin expired the offered command.
    waiting.resolve(true);
    await Promise.all([expired, inProgress]);
    expect(web.start).toHaveBeenCalledExactlyOnceWith({ callId: "current", requestId: 2 });
    expect(sdk.mock.calls).toEqual([[true]]);
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 0, afterRequestId: 0, muted: true });
    expect(track.enabled).toBe(false);
    expect(web.confirm).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 2 }));
  });

  it("reports the observed live sender after SDK signalling rejects a started unmute", async () => {
    const { sdk, track } = setup();
    await toggleMute();
    const metadata = Promise.withResolvers<void>();
    sdk.mockImplementationOnce(async () => {
      track.enabled = true; // Real SDK changes the feed and sender before awaiting sendMetadataUpdate.
      await metadata.promise;
      return false;
    });
    const command = await request();
    const pending = command({ callId: "current", requestId: 3, muted: false });
    await vi.waitFor(() => expect(track.enabled).toBe(true));
    expect(web.start).toHaveBeenCalledWith({ callId: "current", requestId: 3 });
    expect(web.confirm).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 3 }));
    metadata.reject(new Error("delayed Matrix signalling failure"));
    await pending;
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 3, muted: false, failed: true });
    expect(mockCallStore.audioMuted).toBe(false);
  });

  it("can mute again after the SDK enabled the real sender but has not finished its Matrix request", async () => {
    const { call, track, sdk } = setup();
    await toggleMute();
    const { MatrixCall } = await vi.importActual<typeof import("matrix-js-sdk-bastyon/lib/webrtc/call")>(
      "matrix-js-sdk-bastyon/lib/webrtc/call",
    );
    let feedMuted = true;
    const observers = new Set<(muted: boolean) => void>();
    Object.assign(call.localUsermediaFeed, {
      on: (_event: string, handler: (muted: boolean) => void) => observers.add(handler),
      off: (_event: string, handler: (muted: boolean) => void) => observers.delete(handler),
      setAudioVideoMuted: (muted: boolean) => {
        feedMuted = muted;
        observers.forEach(observe => observe(muted));
      },
    });
    const slowNetwork = Promise.withResolvers<void>();
    const metadata = vi.fn().mockReturnValueOnce(slowNetwork.promise).mockResolvedValue(undefined);
    Object.assign(call, {
      client: { getMediaHandler: () => ({ hasAudioDevice: async () => true }) },
      hasUserMediaAudioSender: true, hasLocalUserMediaAudioTrack: true,
      isMicrophoneMuted: () => feedMuted, updateMuteStatus: () => { track.enabled = !feedMuted; },
      sendMetadataUpdate: metadata,
    });
    sdk.mockImplementation(muted => MatrixCall.prototype.setMicrophoneMuted.call(call as unknown as MatrixCall, muted));
    const command = await request();
    const first = command({ callId: "current", requestId: 7, muted: false });
    await vi.waitFor(() => expect(track.enabled).toBe(true));
    const second = command({ callId: "current", requestId: 8, muted: true });
    try {
      await vi.waitFor(() => expect(track.enabled).toBe(false));
      await second;
      expect(web.confirm).toHaveBeenLastCalledWith({ callId: "current", requestId: 8, muted: true });
    } finally {
      slowNetwork.resolve();
      await Promise.all([first, second]);
    }
    expect(mockCallStore.audioMuted).toBe(true);
    expect(web.confirm).toHaveBeenLastCalledWith({ callId: "current", requestId: 8, muted: true });
    expect(observers.size).toBe(0);
  });

  it("never acts on a replacement call after its predecessor waited for permission to start", async () => {
    const previous = setup();
    const admission = Promise.withResolvers<{ started: boolean }>();
    web.start.mockReturnValueOnce(admission.promise);
    const command = await request();
    const pending = command({ callId: "current", requestId: 5, muted: true });
    await vi.waitFor(() => expect(web.start).toHaveBeenCalledOnce());
    const next = setup(false, "next");
    admission.resolve({ started: true });
    await pending;
    expect(previous.sdk).not.toHaveBeenCalled();
    await command({ callId: "next", requestId: 6, muted: true });
    expect(next.track.enabled).toBe(false);
    expect(web.confirm).not.toHaveBeenCalledWith(expect.objectContaining({ callId: "current" }));
  });

  it("reports unknown when the SDK, feed and live sender cannot confirm the same state", async () => {
    const { call, sdk } = setup();
    const command = await request();
    sdk.mockImplementationOnce(async () => { call.isMicrophoneMuted = () => true; return true; });
    await command({ callId: "current", requestId: 6, muted: true });
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 6, muted: null, failed: true });
  });

  it("only requests mute from Vue when the sender is live but the SDK reports muted", async () => {
    const { call, track, sdk } = setup();
    call.isMicrophoneMuted = () => true;
    const command = await request();
    sdk.mockResolvedValueOnce(true);
    await command({ callId: "current", requestId: 6, muted: true });
    expect(mockCallStore.audioMuted).toBe(false); // The unverified mute must not be shown as privacy.
    await toggleMute();
    expect(sdk).toHaveBeenLastCalledWith(true);
    expect(track.enabled).toBe(false);
  });

  it("acknowledges an already-confirmed recovery mute without waiting for another SDK write", async () => {
    const { track, sdk } = setup();
    track.enabled = false;
    const command = await request();
    await command({ callId: "current", requestId: 2, muted: true });
    expect(sdk).not.toHaveBeenCalled();
    expect(web.confirm).toHaveBeenCalledWith({ callId: "current", requestId: 2, muted: true });
  });

  it("retains the request generation when a call replaces its peer", async () => {
    const { sdk, call, feedsChanged } = setup();
    const command = await request();
    await command({ callId: "current", requestId: 11, muted: true });
    call.peerConn = { ...call.peerConn };
    feedsChanged();
    expect(web.bind).toHaveBeenCalledTimes(2);
    await command({ callId: "current", requestId: 11, muted: true });
    expect(sdk).toHaveBeenCalledOnce();
    await toggleMute();
    expect(web.confirm).toHaveBeenLastCalledWith({ callId: "current", requestId: 0, afterRequestId: 11, muted: false });
  });

  it("never redirects an Android native-engine call into the SDK microphone", async () => {
    const { sdk } = setup(true);
    const command = await request();
    await command({ callId: "current", requestId: 1, muted: true });
    expect(web.bind).not.toHaveBeenCalled();
    expect(sdk).not.toHaveBeenCalled();
    expect(web.confirm).not.toHaveBeenCalled();
  });
});
