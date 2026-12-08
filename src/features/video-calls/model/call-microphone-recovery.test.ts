// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallFeed } from "matrix-js-sdk-bastyon/lib/webrtc/callFeed";
import { SDPStreamMetadataPurpose } from "matrix-js-sdk-bastyon/lib/webrtc/callEventTypes";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { matrixState, mockCallStore } from "./call-service.harness";
import { applySavedDevicesExact, setAudioDevice, toggleMute } from "./call-media";

const makeTrack = (id: string) => ({
  kind: "audio", id, readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: id }),
});

async function setup(muted = false) {
  const { MatrixCall } = await vi.importActual<typeof import("matrix-js-sdk-bastyon/lib/webrtc/call")>(
    "matrix-js-sdk-bastyon/lib/webrtc/call",
  );
  let tracks: ReturnType<typeof makeTrack>[] = [];
  const stream = Object.assign(new EventTarget(), {
    getTracks: () => tracks, getAudioTracks: () => tracks, getVideoTracks: () => [],
    addTrack: (t: ReturnType<typeof makeTrack>) => { tracks = [...tracks, t]; },
    removeTrack: (t: ReturnType<typeof makeTrack>) => { tracks = tracks.filter(other => other !== t); },
  });
  const feed = new CallFeed({
    client: {} as MatrixClient, userId: "@caller:test", deviceId: "test", purpose: SDPStreamMetadataPurpose.Usermedia,
    stream: stream as unknown as MediaStream, audioMuted: muted, videoMuted: true,
  });
  const chosen = makeTrack("chosen"), previous = makeTrack("previous");
  const replaceTrack = vi.fn(async (_track: typeof chosen) => {});
  const sender = { track: previous, replaceTrack };
  const call = {
    localUsermediaFeed: feed, localUsermediaStream: stream, isMicrophoneMuted: MatrixCall.prototype.isMicrophoneMuted,
    setMicrophoneMuted: MatrixCall.prototype.setMicrophoneMuted,
    client: { getMediaHandler: () => ({ hasAudioDevice: async () => false }) },
    sendMetadataUpdate: vi.fn().mockResolvedValue(undefined), isRemoteOnHold: vi.fn(() => false), peerConn: { getSenders: () => [sender] },
  };
  mockCallStore.matrixCall = call;
  mockCallStore.audioMuted = muted;
  const capture = vi.fn(async () => ({ getAudioTracks: () => [chosen], getTracks: () => [chosen] }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
  return { call, feed, stream, chosen, previous, sender, replaceTrack, capture };
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  mockCallStore.matrixCall = null;
});

describe("microphone recovery after the SDK loses the audio track", () => {
  it.each([false, true])("restores the saved microphone respecting explicit mute=%s", async muted => {
    const { call, stream, chosen, replaceTrack } = await setup(muted);
    expect(call.isMicrophoneMuted()).toBe(true);
    localStorage.setItem("bastyon_call_audio_device", "chosen");
    await applySavedDevicesExact(call as unknown as Parameters<typeof applySavedDevicesExact>[0]);
    expect(replaceTrack).toHaveBeenCalledWith(chosen);
    expect(stream.getAudioTracks()).toEqual([chosen]);
    expect(call.isMicrophoneMuted()).toBe(muted);
    expect(chosen.enabled).toBe(!muted);
    expect(call.sendMetadataUpdate).toHaveBeenCalledTimes(muted ? 0 : 1);
  });

  it.each(["live", "ended"])("restores the saved ID only if its current matching track is unusable (%s)", async state => {
    const { call, previous, stream, capture, chosen } = await setup();
    previous.readyState = state;
    stream.addTrack(previous);
    localStorage.setItem("bastyon_call_audio_device", previous.id);
    await applySavedDevicesExact(call as unknown as Parameters<typeof applySavedDevicesExact>[0]);
    expect(capture).toHaveBeenCalledTimes(state === "ended" ? 1 : 0);
    expect(stream.getAudioTracks()).toEqual([state === "ended" ? chosen : previous]);
  });

  it.each([true, false])("keeps a pending replacement silent, then applies the latest mute=%s", async muted => {
    const { feed, chosen, replaceTrack } = await setup(!muted);
    let enabledDuringReplace: boolean | undefined;
    replaceTrack.mockImplementationOnce(async track => {
      enabledDuringReplace = track.enabled;
      feed.setAudioVideoMuted(muted, null);
    });
    await setAudioDevice("chosen");
    expect(enabledDuringReplace).toBe(false);
    expect(chosen.enabled).toBe(!muted);
  });

  it.each(["removed", "ended"])("honours mute with a %s track and keeps a refused unmute silent", async state => {
    const { call, chosen, previous, stream } = await setup();
    if (state === "ended") {
      previous.readyState = "ended";
      stream.addTrack(previous);
    }
    await toggleMute();
    expect(mockCallStore.audioMuted).toBe(true);
    expect(previous.enabled).toBe(false);
    await toggleMute(); // The real SDK cannot unmute without a device.
    expect(mockCallStore.audioMuted).toBe(true);
    await setAudioDevice("chosen");
    expect(chosen.enabled).toBe(false);
    expect(call.isMicrophoneMuted()).toBe(true);
  });

  it("applies an explicit unmute once the SDK reacquires a microphone", async () => {
    const { call, feed, stream, chosen } = await setup(true);
    call.setMicrophoneMuted = vi.fn()
      .mockImplementationOnce(async () => { stream.addTrack(chosen); return feed.isAudioMuted(); })
      .mockImplementationOnce(async () => { feed.setAudioVideoMuted(false, null); return feed.isAudioMuted(); });
    await toggleMute();
    expect(call.setMicrophoneMuted).toHaveBeenCalledTimes(2);
    expect(call.setMicrophoneMuted).toHaveBeenNthCalledWith(2, false);
    expect(mockCallStore.audioMuted).toBe(false);
  });

  it.each(["captured", "installed"])("preserves the SDK microphone %s during replacement", async phase => {
    const { sender, stream, chosen, replaceTrack } = await setup();
    const sdkTrack = makeTrack("camera upgrade microphone");
    replaceTrack.mockImplementation(async t => { sender.track = t; });
    replaceTrack.mockImplementationOnce(async t => {
      stream.addTrack(sdkTrack);
      sender.track = phase === "installed" ? sdkTrack : t;
    });
    await setAudioDevice("chosen");
    expect(chosen.stop).toHaveBeenCalledOnce();
    expect(sdkTrack.stop).not.toHaveBeenCalled();
    expect(sender.track).toBe(sdkTrack);
    expect(stream.getAudioTracks()).toEqual([sdkTrack]);
  });

  it("applies overlapping choices in order without waiting for metadata delivery", async () => {
    const { call, replaceTrack, capture, stream, chosen } = await setup();
    const second = makeTrack("second");
    const replacing = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const metadata = Promise.withResolvers<void>();
    call.sendMetadataUpdate.mockReturnValue(metadata.promise);
    replaceTrack.mockImplementationOnce(async () => { started.resolve(); await replacing.promise; });
    const firstChange = setAudioDevice("chosen");
    await started.promise;
    capture.mockResolvedValueOnce({ getAudioTracks: () => [second], getTracks: () => [second] });
    const secondChange = setAudioDevice("second");
    expect(capture).toHaveBeenCalledOnce();
    replacing.resolve();
    await Promise.all([firstChange, secondChange]);
    expect(stream.getAudioTracks()).toEqual([second]);
    expect(chosen.stop).toHaveBeenCalledOnce();
    expect(second.enabled).toBe(true);
    metadata.resolve();
  });

  it("reports successful adoption even when the SDK cannot store the device preference", async () => {
    const { call, chosen, stream } = await setup();
    matrixState.client?.getMediaHandler.mockImplementationOnce(() => { throw new Error("unavailable"); });
    await expect(setAudioDevice("chosen")).resolves.toBe(true);
    expect(stream.getAudioTracks()).toEqual([chosen]);
    expect(chosen.enabled).toBe(true);
    expect(call.sendMetadataUpdate).toHaveBeenCalledOnce();
  });

  it("keeps the previous microphone when the new capture is denied", async () => {
    const { capture, previous, stream, replaceTrack } = await setup();
    stream.addTrack(previous);
    capture.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    await expect(setAudioDevice("chosen")).resolves.toBe(false);
    expect(replaceTrack).not.toHaveBeenCalled();
    expect(stream.getAudioTracks()).toEqual([previous]);
    expect(previous.stop).not.toHaveBeenCalled();
  });

  it("leaves screen-share audio alone when the microphone sender is missing", async () => {
    const { call, chosen, previous, replaceTrack, stream } = await setup();
    Object.assign(call, { localScreensharingStream: { getAudioTracks: () => [previous] } });
    await setAudioDevice("chosen");
    expect(replaceTrack).not.toHaveBeenCalled();
    expect(chosen.stop).toHaveBeenCalledOnce();
    expect(stream.getAudioTracks()).toEqual([]);
  });

  it("skips a web microphone preference on the Android native media engine", async () => {
    const { call, capture } = await setup();
    Object.assign(call.peerConn, { getUserMediaForCall: vi.fn() });
    await setAudioDevice("web-device-id");
    expect(capture).not.toHaveBeenCalled();
  });

  it("keeps a recovered microphone silent while on hold", async () => {
    const { call, chosen } = await setup();
    call.isRemoteOnHold.mockReturnValue(true);
    await setAudioDevice("chosen");
    expect(chosen.enabled).toBe(false);
    expect(call.isMicrophoneMuted()).toBe(false);
  });

  it.each(["ended", "rejected"])("releases a microphone after replacement is %s", async outcome => {
    const { chosen, replaceTrack, stream } = await setup();
    replaceTrack.mockImplementationOnce(async () => {
      if (outcome === "ended") mockCallStore.matrixCall = null;
      else throw new Error("replacement failed");
    });
    await setAudioDevice("chosen");
    expect(chosen.stop).toHaveBeenCalledOnce();
    expect(stream.getAudioTracks()).toEqual([]);
  });
});
