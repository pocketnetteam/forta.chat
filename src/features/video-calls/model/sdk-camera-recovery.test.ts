import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import type { CallFeed } from "matrix-js-sdk-bastyon/lib/webrtc/callFeed";
import { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";
import { CallEvent, MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import { MediaHandler } from "matrix-js-sdk-bastyon/lib/webrtc/mediaHandler";

function createStream() {
  const tracks = ["audio", "video"].map(kind => ({
    kind,
    enabled: true,
    stop: vi.fn(),
    getSettings: () => ({ deviceId: kind }),
  }));
  const stream = {
    clone: (): MediaStream => createStream().stream,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(track => track.kind === "video"),
    getAudioTracks: () => tracks.filter(track => track.kind === "audio"),
  } as unknown as MediaStream;
  return { tracks, stream };
}

function setup() {
  const requested = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<MediaStream>();
  const getUserMedia = vi.fn().mockImplementationOnce(() => {
    requested.resolve();
    return pending.promise;
  });
  vi.stubGlobal("navigator", { mediaDevices: {
    getSupportedConstraints: () => ({}),
    enumerateDevices: async () => [{ kind: "audioinput" }, { kind: "videoinput" }],
    getUserMedia,
  } });
  const client = {
    deviceId: "test-device",
    isFallbackICEServerAllowed: () => false,
    getMediaHandler: (): MediaHandler => handler,
  } as unknown as MatrixClient;
  const handler = new MediaHandler(client);
  return { client, handler, requested: requested.promise, pending, getUserMedia };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("installed Matrix SDK camera recovery", () => {
  it("releases the next queued request after a rejected capture and runs it once", async () => {
    const { handler, getUserMedia, requested, pending } = setup();
    const { stream } = createStream();
    getUserMedia.mockResolvedValueOnce(stream);
    const failure = new Error("camera busy");
    const first = handler.getUserMediaStream(true, true, false);
    await requested;
    const second = handler.getUserMediaStream(true, true, false);
    const expectedFailure = expect(first).rejects.toBe(failure);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    pending.reject(failure);
    await expectedFailure;
    await expect(second).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("stops late tracks after hangup (existing video sender: %s)", async existingSender => {
    const { client, handler, requested, pending } = setup();
    const call = new MatrixCall({ client, roomId: "!local:example.test" });
    const audioOnly = {
      getAudioTracks: () => [{}],
      getVideoTracks: () => [],
    } as unknown as MediaStream;
    vi.spyOn(call, "localUsermediaStream", "get").mockReturnValue(audioOnly);
    vi.spyOn(call, "opponentSupportsSDPStreamMetadata").mockReturnValue(true);
    Object.defineProperty(call, "hasUserMediaVideoSender", { value: existingSender });
    const onError = vi.fn();
    call.on(CallEvent.Error, onError);
    const enabling = call.setLocalVideoMuted(false);
    await requested;
    call.initWithHangup(new MatrixEvent({}));
    const { tracks, stream } = createStream();
    pending.resolve(stream);
    await enabling;
    for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
    expect(handler.userMediaStreams).not.toContain(stream);
    expect(onError).not.toHaveBeenCalled();
  });

  it("disables a live video track when enumeration no longer reports the camera", async () => {
    vi.useFakeTimers();
    const { client, handler } = setup();
    vi.spyOn(handler, "hasVideoDevice").mockResolvedValue(false);
    const call = new MatrixCall({ client, roomId: "!local:example.test" });
    const { stream } = createStream();
    let muted = false;
    const feed = {
      stream,
      isAudioMuted: () => false,
      isVideoMuted: () => muted,
      setAudioVideoMuted: (_audio: boolean | null, video: boolean) => { muted = video; },
    } as unknown as CallFeed;
    vi.spyOn(call, "localUsermediaFeed", "get").mockReturnValue(feed);
    vi.spyOn(call, "sendMetadataUpdate").mockResolvedValue();
    await expect(call.setLocalVideoMuted(true)).resolves.toBe(true);
    expect(stream.getVideoTracks()[0].enabled).toBe(false);
  });

  it("skips queued native acquisition when hangup precedes the native callback", async () => {
    const { client, handler, requested, pending } = setup();
    const earlierRequest = handler.getUserMediaStream(true, false, false);
    await requested;
    const call = new MatrixCall({ client, roomId: "!local:example.test" });
    const getUserMediaForCall = vi.fn().mockResolvedValue(createStream().stream);
    call.peerConn = { getUserMediaForCall } as unknown as RTCPeerConnection;
    vi.spyOn(call, "opponentSupportsSDPStreamMetadata").mockReturnValue(true);
    const queued = Promise.withResolvers<void>();
    const capture = handler.getUserMediaStream.bind(handler);
    vi.spyOn(handler, "getUserMediaStream").mockImplementation((...args) => {
      const result = capture(...args);
      queued.resolve();
      return result;
    });
    const enabling = call.setLocalVideoMuted(false);
    await queued.promise;
    call.initWithHangup(new MatrixEvent({}));
    pending.resolve(createStream().stream);
    await Promise.all([earlierRequest, enabling]);
    expect(getUserMediaForCall).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses the owning peer for native capture (existing video sender: %s)", async existingSender => {
    const { client, handler, pending, getUserMedia } = setup();
    const cached = createStream().stream;
    pending.resolve(cached);
    await handler.getUserMediaStream(true, true);
    const call = new MatrixCall({ client, roomId: "!local:example.test" });
    vi.spyOn(call, "localUsermediaStream", "get").mockReturnValue({
      getVideoTracks: () => [], getAudioTracks: () => [{}],
    } as unknown as MediaStream);
    vi.spyOn(call, "opponentSupportsSDPStreamMetadata").mockReturnValue(true);
    const adopt = vi.spyOn(call, "updateLocalUsermediaStream").mockResolvedValue();
    vi.spyOn(call, "sendMetadataUpdate").mockResolvedValue();
    Object.defineProperty(call, "hasUserMediaVideoSender", { value: existingSender });
    call.on(CallEvent.Error, vi.fn());
    const fresh = createStream().stream;
    const getUserMediaForCall = vi.fn().mockResolvedValue(fresh);
    call.peerConn = { getUserMediaForCall } as unknown as RTCPeerConnection;
    await call.setLocalVideoMuted(false);
    expect(getUserMediaForCall).toHaveBeenCalledOnce();
    expect(getUserMediaForCall.mock.contexts[0]).toBe(call.peerConn);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(handler.userMediaStreams).toEqual([cached]);
    expect(adopt.mock.calls[0][0]).toBe(fresh);
  });
});
