import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { CallEvent, CallErrorCode, MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { MediaHandler } from "matrix-js-sdk-bastyon/lib/webrtc/mediaHandler";

function microphone() {
  const track = { kind: "audio", readyState: "live", enabled: true, getSettings: () => ({ deviceId: "mic" }), stop: vi.fn() };
  const stream = Object.assign(new EventTarget(), { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [],
    clone: (): MediaStream => microphone().stream,
  }) as unknown as MediaStream;
  return { stream, track };
}

function setup(groupCallId?: string) {
  const capture = Promise.withResolvers<MediaStream>();
  const turn = Promise.withResolvers<boolean>();
  const beforeTurn = Promise.withResolvers<void>();
  const getUserMedia = vi.fn(() => capture.promise);
  vi.stubGlobal("navigator", { mediaDevices: { getSupportedConstraints: () => ({}), enumerateDevices: async () => [{ kind: "audioinput" }], getUserMedia } });
  vi.stubGlobal("AudioContext", class { createAnalyser() { return { frequencyBinCount: 0 }; } createMediaStreamSource() { return { connect() {} }; } });
  const client = { deviceId: "device", getDeviceId: () => "device", getUserId: () => "@local:test", getRoom: () => null,
    callEventHandler: { calls: new Map() }, isFallbackICEServerAllowed: () => false, getMediaHandler: (): MediaHandler => media,
    checkTurnServers: vi.fn(() => { beforeTurn.resolve(); return turn.promise; }),
  };
  const sdk = client as unknown as MatrixClient;
  const media = new MediaHandler(sdk);
  const events = vi.fn();
  const makeCall = () => {
    const call = new MatrixCall({ client: sdk, roomId: "!room:test", groupCallId });
    const crypto = vi.fn(async () => {});
    Object.assign(call, { initOpponentCrypto: crypto, createPeerConnection: () => ({}), gotCallFeedsForInvite: vi.fn(), sendVoipEvent: vi.fn() });
    call.on(CallEvent.Error, vi.fn());
    call.on(CallEvent.OutgoingMicrophoneReady, events);
    return { call, crypto };
  };
  return { capture, turn, beforeTurn, getUserMedia, media, makeCall, events };
}

afterEach(() => vi.unstubAllGlobals());

describe("first outgoing microphone capture", () => {
  it("reports the acquired stream to its own call before crypto and a delayed TURN check", async () => {
    const { capture, turn, beforeTurn, makeCall, events } = setup();
    const { call, crypto } = makeCall();
    const { stream } = microphone();
    const placing = call.placeVoiceCall();
    capture.resolve(stream);
    await beforeTurn.promise;
    try {
      expect(events).toHaveBeenCalledExactlyOnceWith(stream, call);
      expect(events.mock.invocationCallOrder[0]).toBeLessThan(crypto.mock.invocationCallOrder[0]);
      expect(call.localUsermediaStream).toBeUndefined();
    } finally {
      turn.resolve(true);
      await placing;
    }
  });

  it("releases a capture that finishes after hangup without announcing it", async () => {
    const { capture, turn, makeCall, events, media } = setup();
    const { call, crypto } = makeCall();
    const { stream, track } = microphone();
    const placing = call.placeVoiceCall();
    call.hangup(CallErrorCode.UserHangup, true);
    turn.resolve(true);
    capture.resolve(stream);
    await placing;
    expect(events).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(media.userMediaStreams).not.toContain(stream);
    expect(crypto).not.toHaveBeenCalled();
  });

  it("does not report a reused capture to another call", async () => {
    const { capture, turn, makeCall, getUserMedia, events } = setup();
    const first = makeCall().call;
    const second = makeCall().call;
    const { stream } = microphone();
    turn.resolve(true);
    capture.resolve(stream);
    await first.placeVoiceCall();
    await second.placeVoiceCall();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(events).toHaveBeenCalledExactlyOnceWith(stream, first);
  });

  it("preserves a glare successor's capture without announcing it for the old outgoing call", async () => {
    const { capture, turn, makeCall, events } = setup();
    const old = makeCall().call;
    const successor = makeCall().call;
    const received = vi.fn();
    Object.assign(successor, { queueGotCallFeedsForAnswer: received });
    Reflect.deleteProperty(old, "gotCallFeedsForInvite");
    const placing = old.placeVoiceCall();
    old.replacedBy(successor);
    const { stream, track } = microphone();
    capture.resolve(stream);
    turn.resolve(true);
    await placing;
    expect(events).not.toHaveBeenCalled();
    expect(received).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ stream })]);
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("never reports a failed acquisition", async () => {
    const { capture, makeCall, events } = setup();
    const { call, crypto } = makeCall();
    const failed = vi.fn();
    Object.assign(call, { getUserMediaFailed: failed });
    const placing = call.placeVoiceCall();
    const denied = new DOMException("Microphone permission denied", "NotAllowedError");
    capture.reject(denied);
    await placing;
    expect(failed).toHaveBeenCalledExactlyOnceWith(denied);
    expect(events).not.toHaveBeenCalled();
    expect(crypto).not.toHaveBeenCalled();
  });

  it("does not report a group microphone capture", async () => {
    const { capture, turn, makeCall, events } = setup("an-established-group");
    capture.resolve(microphone().stream);
    turn.resolve(true);
    await makeCall().call.placeVoiceCall();
    expect(events).not.toHaveBeenCalled();
  });
});
