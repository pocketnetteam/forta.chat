import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { CallErrorCode, CallEvent, CallState, MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import type { CallFeed } from "matrix-js-sdk-bastyon/lib/webrtc/callFeed";
import { MediaHandler } from "matrix-js-sdk-bastyon/lib/webrtc/mediaHandler";
import { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";

function track(kind: "audio" | "video") {
  const value = { kind, enabled: true, readyState: "live", getSettings: () => ({ deviceId: kind }),
    stop: vi.fn(() => { value.readyState = "ended"; }),
  };
  return value;
}

type Track = ReturnType<typeof track>;
function makeStream(...initial: Track[]): MediaStream {
  let tracks = initial;
  return { id: "local", getTracks: () => [...tracks], getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
    getVideoTracks: () => tracks.filter(t => t.kind === "video"), addTrack: (t: Track) => { tracks = [...tracks, t]; },
    removeTrack: (t: Track) => { tracks = tracks.filter(other => other !== t); }, getTrackById: () => null,
  } as unknown as MediaStream;
}

function setup() {
  const microphone = track("audio"), stream = makeStream(microphone);
  const capture = vi.fn(async (c: MediaStreamConstraints) => makeStream(...(c.audio ? [track("audio")] : []), track("video")));
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3_1) AppleWebKit/605.1.15", mediaDevices: {
    getUserMedia: capture, enumerateDevices: async () => [{ kind: "audioinput" }, { kind: "videoinput" }], getSupportedConstraints: () => ({}),
  } });
  const client = { deviceId: "device", isFallbackICEServerAllowed: () => false, getMediaHandler: (): MediaHandler => media } as unknown as MatrixClient;
  const media = new MediaHandler(client), call = new MatrixCall({ client, roomId: "!room:test" });
  let muted = true;
  const feed = { stream, purpose: "m.usermedia", isAudioMuted: () => !microphone.enabled,
    isVideoMuted: () => muted || !stream.getVideoTracks().length,
    setAudioVideoMuted: (_a: boolean | null, v: boolean | null) => { if (v !== null) muted = v; },
  } as unknown as CallFeed;
  vi.spyOn(call, "localUsermediaFeed", "get").mockReturnValue(feed);
  vi.spyOn(call, "opponentSupportsSDPStreamMetadata").mockReturnValue(true);
  vi.spyOn(call, "sendMetadataUpdate").mockResolvedValue();
  const makeSender = (current: Track) => { const s = { track: current, replaceTrack: vi.fn(async (t: Track) => { s.track = t; }) }; return s; };
  const audio = { direction: "sendrecv", sender: makeSender(microphone) };
  const transceivers = new Map([["m.usermedia:audio", audio]]);
  const available = [audio];
  const addTrack = vi.fn((t: Track) => { const video = { direction: "sendrecv", sender: makeSender(t) }; available.push(video); return video.sender; });
  Object.assign(call, { transceivers, peerConn: { addTrack, getTransceivers: () => available } });
  const onError = vi.fn(); call.on(CallEvent.Error, onError);
  return { call, media, capture, microphone, stream, audio, available, addTrack, onError };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("keeps an established call muted if the SDK cannot reacquire its missing microphone sender", async () => {
  const { call, media, microphone, onError } = setup();
  microphone.enabled = false;
  Object.assign(call, { state: CallState.Connected, transceivers: new Map() });
  vi.spyOn(media, "hasAudioDevice").mockResolvedValue(true);
  const capture = vi.spyOn(media, "getUserMediaStream").mockRejectedValue(new Error("microphone busy"));
  const hangup = vi.spyOn(call, "hangup");
  await expect(call.setMicrophoneMuted(false)).resolves.toBe(true);
  expect(capture).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: CallErrorCode.NoUserMedia }), call);
  expect(hangup).not.toHaveBeenCalled();
  expect(call.state).toBe(CallState.Connected);
  expect(microphone.enabled).toBe(false);
});

describe("adding an iOS 17 camera to an established call microphone", () => {
  it("keeps the original audio track and sender through camera stop and reacquisition", async () => {
    vi.useFakeTimers();
    const { call, capture, microphone, stream, audio, available, addTrack } = setup();
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(false);
    expect(capture.mock.calls[0][0].audio).toBe(false);
    const first = stream.getVideoTracks()[0];
    await call.setLocalVideoMuted(true); await vi.advanceTimersByTimeAsync(121);
    expect(first.readyState).toBe("ended");
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(false);
    expect(capture.mock.calls.map(([c]) => c.audio)).toEqual([false, false]);
    expect(stream.getAudioTracks()).toEqual([microphone]); expect(audio.sender.track).toBe(microphone);
    expect(microphone.stop).not.toHaveBeenCalled(); expect(audio.sender.replaceTrack).not.toHaveBeenCalled();
    expect(addTrack).toHaveBeenCalledTimes(1); expect(available[1].sender.track).toBe(stream.getVideoTracks()[0]);
  });

  it("leaves a muted microphone untouched while recovering from denied camera access", async () => {
    const { call, capture, microphone, stream, audio, onError } = setup();
    microphone.enabled = false; capture.mockRejectedValueOnce(new Error("Camera denied"));
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(false);
    expect(capture.mock.calls.map(([c]) => c.audio)).toEqual([false, false]);
    expect(stream.getAudioTracks()).toEqual([microphone]); expect(microphone.enabled).toBe(false);
    expect(microphone.stop).not.toHaveBeenCalled(); expect(audio.sender.replaceTrack).not.toHaveBeenCalled();
  });

  it.each(["mute", "hangup"])("releases a pending camera after %s without replacing the microphone", async action => {
    const { call, capture, microphone, stream, addTrack, onError } = setup();
    const requested = Promise.withResolvers<void>(), camera = Promise.withResolvers<MediaStream>(), video = track("video");
    capture.mockImplementationOnce(() => { requested.resolve(); return camera.promise; });
    const observer = vi.fn();
    const first = call.setLocalVideoMuted(false, observer); await requested.promise;
    if (action === "mute") await call.setLocalVideoMuted(true);
    else call.initWithHangup(new MatrixEvent({}));
    camera.resolve(makeStream(video)); await first;
    expect(observer).not.toHaveBeenCalled();
    expect(video.stop).toHaveBeenCalledOnce(); expect(addTrack).not.toHaveBeenCalled();
    expect(stream.getVideoTracks()).toHaveLength(0); expect(microphone.stop).not.toHaveBeenCalled(); expect(onError).not.toHaveBeenCalled();
  });
  it("coalesces repeated enables and preserves hold across the pending acquisition", async () => {
    const { call, capture, microphone, available, addTrack } = setup();
    const requested = Promise.withResolvers<void>();
    const camera = Promise.withResolvers<MediaStream>();
    const video = track("video");
    capture.mockImplementationOnce(() => { requested.resolve(); return camera.promise; });
    const observer = vi.fn();
    const first = call.setLocalVideoMuted(false, observer);
    const second = call.setLocalVideoMuted(false);
    await requested.promise;
    call.setRemoteOnHold(true);
    camera.resolve(makeStream(video));
    await Promise.all([first, second]);
    expect(observer).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
    expect(addTrack).toHaveBeenCalledOnce();
    expect(available[1].direction).toBe("sendonly");
    expect(video.enabled).toBe(false);
    expect(microphone.enabled).toBe(false);
  });

  it("adopts a camera chosen in the app before the first video sender without reopening any device", async () => {
    const { call, capture, stream, microphone, available } = setup();
    const chosen = track("video");
    chosen.enabled = false;
    stream.addTrack(chosen as unknown as MediaStreamTrack);
    const observer = vi.fn();
    await expect(call.setLocalVideoMuted(false, observer)).resolves.toBe(false);
    expect(observer).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(stream.getVideoTracks()).toEqual([chosen]);
    expect(available[1].sender.track).toBe(chosen);
    expect(chosen.enabled).toBe(true);
    expect(microphone.stop).not.toHaveBeenCalled();
  });

  it("keeps a camera selected by another operation while its own acquisition is pending", async () => {
    const { call, capture, stream, microphone, available, addTrack } = setup();
    const requested = Promise.withResolvers<void>();
    const camera = Promise.withResolvers<MediaStream>();
    const stale = track("video");
    const chosen = track("video");
    capture.mockImplementationOnce(() => { requested.resolve(); return camera.promise; });
    const enabling = call.setLocalVideoMuted(false);
    await requested.promise;
    stream.addTrack(chosen as unknown as MediaStreamTrack);
    addTrack(chosen);
    camera.resolve(makeStream(stale));
    await enabling;
    expect(stale.stop).toHaveBeenCalledOnce();
    expect(stream.getVideoTracks()).toEqual([chosen]);
    expect(available[1].sender.track).toBe(chosen);
    expect(chosen.stop).not.toHaveBeenCalled();
    expect(microphone.stop).not.toHaveBeenCalled();
  });

  it("releases the camera on addTrack failure and succeeds on a subsequent attempt", async () => {
    const { call, capture, microphone, addTrack, onError } = setup();
    const failed = track("video");
    capture.mockResolvedValueOnce(makeStream(failed));
    addTrack.mockImplementationOnce(() => { throw new Error("Cannot add camera"); });
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(true);
    expect(failed.stop).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(false);
    expect(microphone.stop).not.toHaveBeenCalled();
  });

  it("cleans up every unadopted acquisition track on an invalid stream", async () => {
    const { call, capture, microphone, addTrack } = setup();
    const left = track("video");
    const right = track("video");
    capture.mockResolvedValueOnce(makeStream(left, right));
    await expect(call.setLocalVideoMuted(false)).resolves.toBe(true);
    expect(left.stop).toHaveBeenCalledOnce();
    expect(right.stop).toHaveBeenCalledOnce();
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(addTrack).not.toHaveBeenCalled();
  });

  it("keeps sendonly on the reused video transceiver and honors a mute during replaceTrack", async () => {
    vi.useFakeTimers();
    const { call, capture, available, microphone, stream } = setup();
    await call.setLocalVideoMuted(false);
    await call.setLocalVideoMuted(true);
    await vi.advanceTimersByTimeAsync(121);
    available[1].direction = "sendonly";
    await call.setLocalVideoMuted(false);
    expect(available[1].direction).toBe("sendonly");
    await call.setLocalVideoMuted(true);
    await vi.advanceTimersByTimeAsync(121);
    const requested = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const cancelled = track("video");
    capture.mockResolvedValueOnce(makeStream(cancelled));
    available[1].sender.replaceTrack.mockImplementationOnce(async t => {
      requested.resolve();
      await finish.promise;
      available[1].sender.track = t;
    });
    const enable = call.setLocalVideoMuted(false);
    await requested.promise;
    await call.setLocalVideoMuted(true);
    finish.resolve();
    await enable;
    expect(cancelled.stop).toHaveBeenCalledOnce();
    expect(stream.getVideoTracks()).toHaveLength(0);
    expect(microphone.stop).not.toHaveBeenCalled();
  });

  it("keeps the existing dual capture for web clients outside the affected iOS version", async () => {
    const { call, capture } = setup();
    vi.stubGlobal("navigator", { ...navigator, userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15" });
    await call.setLocalVideoMuted(false);
    expect(capture.mock.calls[0][0].audio).toBeTruthy();
    expect(capture.mock.calls[0][0].video).toBeTruthy();
  });

  it("reports the exact new camera and retained microphone to the request that initiated capture", async () => {
    const { call, capture, stream, microphone, available } = setup();
    const requested = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<MediaStream>();
    const camera = track("video");
    capture.mockImplementationOnce(() => { requested.resolve(); return pending.promise; });
    const initiator = vi.fn((_video: MediaStreamTrack, _mic: MediaStreamTrack) => ({
      attached: stream.getVideoTracks(),
      sending: available[1].sender.track,
      muted: call.isLocalVideoMuted(),
    }));
    const joiner = vi.fn();
    const first = call.setLocalVideoMuted(false, initiator);
    await requested.promise;
    const second = call.setLocalVideoMuted(false, joiner);
    expect(initiator).not.toHaveBeenCalled();
    pending.resolve(makeStream(camera));
    await Promise.all([first, second]);
    expect(initiator).toHaveBeenCalledExactlyOnceWith(camera, microphone);
    expect(initiator.mock.results[0].value).toEqual({ attached: [camera], sending: camera, muted: false });
    expect(joiner).not.toHaveBeenCalled();
    await call.setLocalVideoMuted(false, joiner);
    expect(joiner).not.toHaveBeenCalled();
  });

  it("does not report a cached camera clone as fresh capture", async () => {
    const { call, media, capture, stream } = setup();
    const cloned = track("video");
    const cached = Object.assign(makeStream(track("video")), { clone: () => makeStream(cloned) });
    Object.assign(media, { localUserMediaStream: cached, videoInput: "video" });
    const observer = vi.fn();
    await expect(call.setLocalVideoMuted(false, observer)).resolves.toBe(false);
    expect(stream.getVideoTracks()).toEqual([cloned]);
    expect(capture).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
  });

  it("reports a later fresh reacquisition before metadata acknowledgment and isolates observer errors", async () => {
    vi.useFakeTimers();
    const { call, stream, available, microphone } = setup();
    await call.setLocalVideoMuted(false);
    await call.setLocalVideoMuted(true);
    await vi.advanceTimersByTimeAsync(121);
    const ack = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.mocked(call.sendMetadataUpdate).mockImplementationOnce(() => { started.resolve(); return ack.promise; });
    const observer = vi.fn(() => { throw new Error("Unusable observer"); });
    const enabling = call.setLocalVideoMuted(false, observer);
    await started.promise;
    expect(observer).toHaveBeenCalledExactlyOnceWith(stream.getVideoTracks()[0], microphone);
    expect(available[1].sender.track).toBe(stream.getVideoTracks()[0]);
    ack.resolve();
    await expect(enabling).resolves.toBe(false);
  });

  it("releases the native camera owned by the muted peer while a metadata acknowledgment is pending", async () => {
    vi.useFakeTimers();
    const { call, stream, microphone } = setup();
    await call.setLocalVideoMuted(false);
    const releaseCameraForCall = vi.fn();
    Object.assign(call.peerConn!, { releaseCameraForCall });
    const ack = Promise.withResolvers<void>();
    vi.mocked(call.sendMetadataUpdate).mockReturnValueOnce(ack.promise);
    const muted = call.setLocalVideoMuted(true);
    await vi.advanceTimersByTimeAsync(119);
    expect(releaseCameraForCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(releaseCameraForCall).toHaveBeenCalledOnce();
    expect(stream.getVideoTracks()).toHaveLength(0);
    expect(stream.getAudioTracks()).toEqual([microphone]);
    ack.resolve();
    await muted;
  });

  it("cancels the hardware release when re-enabled before the dark frame delay", async () => {
    vi.useFakeTimers();
    const { call, stream } = setup();
    await call.setLocalVideoMuted(false);
    const releaseCameraForCall = vi.fn();
    Object.assign(call.peerConn!, { releaseCameraForCall });
    await call.setLocalVideoMuted(true);
    await vi.advanceTimersByTimeAsync(80);
    await call.setLocalVideoMuted(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(releaseCameraForCall).not.toHaveBeenCalled();
    expect(stream.getVideoTracks()[0].readyState).toBe("live");
  });

});
