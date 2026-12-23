// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallFeed } from "matrix-js-sdk-bastyon/lib/webrtc/callFeed";
import { SDPStreamMetadataPurpose } from "matrix-js-sdk-bastyon/lib/webrtc/callEventTypes";
import type { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { matrixState, mockCallStore, mockNativeWebRTCMethods } from "./call-service.harness";
import { bindWebMicrophone, changeWebMicrophone } from "./android-web-microphone";
import { applyBrowserMicrophoneMute, applySavedDevicesExact, setAudioDevice, toggleMute, watchMicrophone, unwatchMicrophone } from "./call-media";

const makeTrack = (id: string) => Object.assign(new EventTarget(), {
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
  replaceTrack.mockImplementation(async t => { sender.track = t; });
  const call = {
    state: "connected", localUsermediaFeed: feed, localUsermediaStream: stream, isMicrophoneMuted: MatrixCall.prototype.isMicrophoneMuted,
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
    const { call, chosen, previous, stream, capture } = await setup();
    if (state === "ended") {
      capture.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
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

async function connected(muted = false) {
  const fixture = await setup(muted);
  const { call, previous, stream } = fixture;
  previous.enabled = !muted;
  stream.addTrack(previous);
  call.client.getMediaHandler = () => ({ hasAudioDevice: async () => true });
  const matrix = call as unknown as Parameters<typeof watchMicrophone>[0];
  const end = () => {
    previous.readyState = "ended";
    previous.dispatchEvent(new Event("ended"));
  };
  return { ...fixture, matrix, end };
}

describe("ended microphone retained by the SDK", () => {
  it("replaces a dead sender on explicit unmute even with a positive device enumeration", async () => {
    const { end, sender, chosen, stream } = await connected(true);
    end();
    await toggleMute();
    expect(sender.track).toBe(chosen);
    expect(stream.getAudioTracks()).toEqual([chosen]);
    expect(chosen.enabled).toBe(true);
    expect(mockCallStore.audioMuted).toBe(false);
  });

  it("uses the original device once, ignoring live mute and duplicate events", async () => {
    const { matrix, end, previous, capture, sender, chosen } = await connected();
    watchMicrophone(matrix);
    previous.dispatchEvent(new Event("mute"));
    expect(capture).not.toHaveBeenCalled();
    end();
    end();
    await vi.waitFor(() => expect(sender.track).toBe(chosen));
    expect(capture).toHaveBeenCalledExactlyOnceWith({ audio: { deviceId: { exact: previous.id } } });
    expect(chosen.enabled).toBe(true);
  });

  it.each(["muted", "hold", "detached", "native", "other sender"])("does not capture when %s", async reason => {
    const { matrix, end, call, sender, capture } = await connected(reason === "muted");
    if (reason === "native") Object.assign(call.peerConn, { getUserMediaForCall: vi.fn() });
    watchMicrophone(matrix);
    if (reason === "hold") call.isRemoteOnHold.mockReturnValue(true);
    if (reason === "detached") unwatchMicrophone(matrix);
    if (reason === "other sender") sender.track = makeTrack("other");
    end();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(capture).not.toHaveBeenCalled();
  });

  it.each(["permission", "replace", "swapped", "late hangup", "hangup", "peer", "unwire"])("cannot transmit after cancellation during %s", async phase => {
    const { matrix, call, end, sender, capture, replaceTrack, chosen } = await connected();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    if (["replace", "swapped", "late hangup"].includes(phase)) {
      replaceTrack.mockImplementationOnce(async t => {
        expect(t.enabled).toBe(false);
        if (phase !== "replace") sender.track = t;
        started.resolve();
        await gate.promise;
        sender.track = t;
      });
    } else {
      capture.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return { getAudioTracks: () => [chosen], getTracks: () => [chosen] };
      });
    }
    watchMicrophone(matrix);
    end();
    await started.promise;
    if (phase === "hangup" || phase === "late hangup") call.state = "ended";
    else if (phase === "peer") call.peerConn = { ...call.peerConn };
    else if (phase === "unwire") unwatchMicrophone(matrix);
    else await toggleMute();
    gate.resolve();
    await vi.waitFor(() => expect(chosen.stop).toHaveBeenCalledOnce());
    expect(chosen.enabled).toBe(false);
    if (phase === "late hangup") expect(sender.track.enabled).toBe(false);
    if (["permission", "replace", "swapped"].includes(phase)) {
      expect(mockCallStore.audioMuted).toBe(true);
      expect(sender.track.enabled).toBe(false);
    }
  });
});

describe("mute intent during SDK work", () => {
  it("blocks capture when the track ends while SDK device enumeration is pending", async () => {
    const { call, matrix, capture, end, previous } = await connected();
    const enumeration = Promise.withResolvers<boolean>();
    call.client.getMediaHandler = () => ({ hasAudioDevice: () => enumeration.promise });
    watchMicrophone(matrix);
    const mute = toggleMute();
    end();
    await new Promise(resolve => setTimeout(resolve, 0));
    enumeration.resolve(false);
    await mute;
    expect(capture).not.toHaveBeenCalled();
    expect(previous.enabled).toBe(false);
    expect(mockCallStore.audioMuted).toBe(true);
    expect(call.isMicrophoneMuted()).toBe(true);
  });

  it("prevents a delayed capture from surviving media teardown while the SDK is still connected", async () => {
    const { releaseLocalMedia } = await import("./call-events");
    const { matrix, capture, end, chosen, replaceTrack } = await connected();
    const gate = Promise.withResolvers<void>();
    capture.mockImplementationOnce(async () => {
      await gate.promise;
      return { getAudioTracks: () => [chosen], getTracks: () => [chosen] };
    });
    watchMicrophone(matrix);
    end();
    releaseLocalMedia(matrix);
    gate.resolve();
    await vi.waitFor(() => expect(chosen.stop).toHaveBeenCalledOnce());
    expect(replaceTrack).not.toHaveBeenCalled();
  });
});

describe("WebView recovery from the native screen", () => {
  it("can request unmute after a confirmed ended mute, even if admission was delayed", async () => {
    const { call, matrix, capture, end, chosen, sender } = await connected();
    const admission = Promise.withResolvers<{ started: boolean }>();
    const confirm = vi.fn().mockResolvedValue(undefined);
    mockNativeWebRTCMethods.confirmWebMicrophoneState = confirm;
    mockNativeWebRTCMethods.startWebMicrophoneRequest = vi.fn()
      .mockReturnValueOnce(admission.promise).mockResolvedValue({ started: true });
    watchMicrophone(matrix);
    bindWebMicrophone(matrix);
    const mute = changeWebMicrophone(matrix, true, applyBrowserMicrophoneMute, 1);
    end();
    admission.resolve({ started: true });
    await mute;
    expect(capture).not.toHaveBeenCalled();
    expect(call.isMicrophoneMuted()).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ requestId: 1, muted: true }));
    await changeWebMicrophone(matrix, false, applyBrowserMicrophoneMute, 2);
    expect(sender.track).toBe(chosen);
    expect(chosen.enabled).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ requestId: 2, muted: false }));
  });

  it("cancels a pending native unmute immediately on the next mute", async () => {
    const { matrix, capture, end, chosen, replaceTrack } = await connected(true);
    mockNativeWebRTCMethods.startWebMicrophoneRequest = vi.fn().mockResolvedValue({ started: true });
    const gate = Promise.withResolvers<void>();
    capture.mockImplementationOnce(async () => {
      await gate.promise;
      return { getAudioTracks: () => [chosen], getTracks: () => [chosen] };
    });
    watchMicrophone(matrix);
    bindWebMicrophone(matrix);
    end();
    const unmute = changeWebMicrophone(matrix, false, applyBrowserMicrophoneMute, 1);
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const mute = changeWebMicrophone(matrix, true, applyBrowserMicrophoneMute, 2);
    gate.resolve();
    await Promise.all([unmute, mute]);
    expect(chosen.stop).toHaveBeenCalledOnce();
    expect(replaceTrack).not.toHaveBeenCalled();
    expect(mockCallStore.audioMuted).toBe(true);
  });
});

it("reports mute when the replacement itself ends before replaceTrack resolves", async () => {
  const { matrix, call, end, chosen, sender, replaceTrack } = await connected();
  replaceTrack.mockImplementationOnce(async next => {
    sender.track = next;
    next.readyState = "ended";
  });
  watchMicrophone(matrix);
  end();
  await vi.waitFor(() => expect(chosen.stop).toHaveBeenCalledOnce());
  expect(sender.track.enabled).toBe(false);
  expect(mockCallStore.audioMuted).toBe(true);
  expect(call.isMicrophoneMuted()).toBe(true);
});

it("confirms WebView mute while the sender has swapped but its promise is still pending", async () => {
  const { matrix, end, sender, chosen, replaceTrack } = await connected();
  const confirm = vi.fn().mockResolvedValue(undefined);
  mockNativeWebRTCMethods.confirmWebMicrophoneState = confirm;
  const gate = Promise.withResolvers<void>();
  replaceTrack.mockImplementationOnce(async next => {
    sender.track = next;
    await gate.promise;
  });
  watchMicrophone(matrix);
  bindWebMicrophone(matrix);
  end();
  await vi.waitFor(() => expect(sender.track).toBe(chosen));
  try {
    await toggleMute();
    expect(chosen.enabled).toBe(false);
    expect(mockCallStore.audioMuted).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ muted: true, requestId: 0 }));
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(chosen.stop).toHaveBeenCalledOnce());
  expect(sender.track.enabled).toBe(false);
});

it.each(["resume", "mute", "peer"])("handles ended during ICE reconnect with %s", async mode => {
  const { call, matrix, capture, end, chosen, sender } = await connected();
  watchMicrophone(matrix);
  call.state = "connecting";
  end();
  if (mode === "mute") await toggleMute();
  if (mode === "peer") call.peerConn = { ...call.peerConn };
  expect(capture).not.toHaveBeenCalled();
  call.state = "connected";
  watchMicrophone(matrix);
  watchMicrophone(matrix);
  if (mode === "mute") {
    expect(capture).not.toHaveBeenCalled();
    expect(sender.track.enabled).toBe(false);
  } else {
    await vi.waitFor(() => expect(sender.track).toBe(chosen));
    expect(capture).toHaveBeenCalledOnce();
    expect(chosen.enabled).toBe(true);
  }
});

it.each(["capture", "replace", "mute", "mute-swapped"])("keeps the active call's mute policy across ICE loss during %s", async phase => {
  const { call, matrix, end, capture, replaceTrack, chosen, sender } = await connected();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  if (phase === "replace" || phase === "mute-swapped") {
    replaceTrack.mockImplementationOnce(async next => {
      sender.track = next;
      started.resolve();
      await gate.promise;
    });
  } else {
    capture.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { getAudioTracks: () => [chosen], getTracks: () => [chosen] };
    });
  }
  watchMicrophone(matrix);
  end();
  await started.promise;
  call.state = "connecting";
  const mute = phase.startsWith("mute");
  if (mute) await toggleMute();
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  call.state = "connected";
  watchMicrophone(matrix);
  expect(capture).toHaveBeenCalledOnce();
  expect(sender.track.enabled).toBe(!mute);
  expect(mockCallStore.audioMuted).toBe(mute);
  if (!mute) expect(sender.track).toBe(chosen);
  else expect(chosen.stop).toHaveBeenCalledOnce();
});

it("observes another ended track installed during the same ICE interruption", async () => {
  const { call, matrix, end, capture, chosen, sender } = await connected();
  const second = makeTrack("second");
  watchMicrophone(matrix);
  end();
  call.state = "connecting";
  await vi.waitFor(() => expect(sender.track).toBe(chosen));
  chosen.readyState = "ended";
  chosen.dispatchEvent(new Event("ended"));
  capture.mockResolvedValueOnce({ getAudioTracks: () => [second], getTracks: () => [second] });
  expect(capture).toHaveBeenCalledOnce();
  call.state = "connected";
  watchMicrophone(matrix);
  await vi.waitFor(() => expect(sender.track).toBe(second));
  expect(second.enabled).toBe(true);
});
