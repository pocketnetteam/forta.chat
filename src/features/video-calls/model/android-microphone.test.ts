// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockAddListener, mockCallStore } from "./call-service.harness";
import { syncAndroidMicrophone } from "./android-microphone";
import { toggleMute } from "./call-media";

function setup() {
  const placeholder = { kind: "audio", enabled: true, readyState: "live" };
  const setMicrophoneMutedForCall = vi.fn<(callId: string, muted: boolean) => Promise<boolean>>()
    .mockImplementation(async (_callId, muted) => muted);
  const getMicrophoneMutedForCall = vi.fn<(callId: string) => Promise<boolean>>().mockResolvedValue(false);
  const placeholderStream = { getAudioTracks: () => [placeholder] };
  const feed = { stream: placeholderStream, setAudioVideoMuted: vi.fn(), isAudioMuted: () => !placeholder.enabled };
  const call = {
    callId: "active", state: "connected", localUsermediaFeed: feed, localUsermediaStream: placeholderStream,
    peerConn: { getUserMediaForCall: vi.fn(), getMicrophoneMutedForCall, getSenders: () => [{ track: placeholder }], setMicrophoneMutedForCall },
    isRemoteOnHold: () => false, isMicrophoneMuted: () => !placeholder.enabled,
    setMicrophoneMuted: vi.fn(async (muted: boolean) => { placeholder.enabled = !muted; return muted; }),
    sendMetadataUpdate: vi.fn().mockResolvedValue(undefined),
  };
  mockCallStore.matrixCall = call;
  mockCallStore.audioMuted = false;
  return { call, feed, setMicrophoneMutedForCall, getMicrophoneMutedForCall, placeholder };
}

afterEach(() => {
  mockCallStore.matrixCall = null;
  mockCallStore.audioMuted = false;
});

describe("microphone control from Vue with the Android native media engine", () => {
  it("waits for the hardware mute before updating the button and feed, then explicitly unmutes", async () => {
    const { call, feed, setMicrophoneMutedForCall } = setup();
    const ack = Promise.withResolvers<boolean>();
    setMicrophoneMutedForCall.mockReturnValueOnce(ack.promise);
    const pending = toggleMute();
    expect(setMicrophoneMutedForCall).toHaveBeenCalledWith("active", true);
    expect(mockCallStore.audioMuted).toBe(false);
    ack.resolve(true);
    await pending;
    expect(mockCallStore.audioMuted).toBe(true);
    expect(feed.setAudioVideoMuted).toHaveBeenLastCalledWith(true, null);
    await toggleMute();
    expect(setMicrophoneMutedForCall).toHaveBeenLastCalledWith("active", false);
    expect(mockCallStore.audioMuted).toBe(false);
    expect(feed.setAudioVideoMuted).toHaveBeenLastCalledWith(false, null);
    expect(call.setMicrophoneMuted).not.toHaveBeenCalled();
  });

  it.each(["rejected", "unavailable"])("keeps the previous state when the native method is %s", async outcome => {
    const { call, setMicrophoneMutedForCall } = setup();
    if (outcome === "rejected") setMicrophoneMutedForCall.mockRejectedValueOnce(new Error("call already ended"));
    else Reflect.deleteProperty(call.peerConn, "setMicrophoneMutedForCall");
    await toggleMute();
    expect(mockCallStore.audioMuted).toBe(false);
    expect(call.setMicrophoneMuted).not.toHaveBeenCalled();
  });

  it("binds an already-created native peer even when its diagnostics were attached earlier", async () => {
    const { call } = setup();
    const bindMicrophoneCall = vi.fn().mockResolvedValue(undefined);
    Object.assign(call.peerConn, { bindMicrophoneCall, __callServiceDiagAttached: true });
    Object.assign(call, { on: vi.fn(), off: vi.fn() });
    const { wireCallEvents, unwireCallEvents } = await import("./call-events");
    try {
      wireCallEvents(call as unknown as Parameters<typeof wireCallEvents>[0], "incoming");
      expect(bindMicrophoneCall).toHaveBeenCalledWith("active");
    } finally {
      unwireCallEvents();
    }
  });

  it("rechecks the same native peer on ICE recovery without issuing an unmute", async () => {
    const { call, getMicrophoneMutedForCall, setMicrophoneMutedForCall, placeholder } = setup();
    const handlers = new Map<string, (state: string) => void>();
    Object.assign(call.peerConn, { __callServiceDiagAttached: true });
    Object.assign(call, { on: (name: string, handler: (state: string) => void) => handlers.set(name, handler), off: vi.fn() });
    const { wireCallEvents, unwireCallEvents } = await import("./call-events");
    try {
      wireCallEvents(call as unknown as Parameters<typeof wireCallEvents>[0], "incoming");
      getMicrophoneMutedForCall.mockRejectedValueOnce(new Error("sender still retiring")).mockResolvedValueOnce(true);
      const state = handlers.get("State")!;
      state("connected");
      state("connecting");
      state("connected");
      await vi.waitFor(() => expect(mockCallStore.audioMuted).toBe(true));
      expect(getMicrophoneMutedForCall.mock.calls).toEqual([["active"], ["active"]]);
      expect(placeholder.enabled).toBe(false);
      expect(setMicrophoneMutedForCall).not.toHaveBeenCalled();
      expect(call.setMicrophoneMuted).not.toHaveBeenCalled();
    } finally {
      unwireCallEvents();
    }
  });

  it("uses a hardware readback after a native-screen mute and filters events for other calls", async () => {
    const { call, getMicrophoneMutedForCall, setMicrophoneMutedForCall } = setup();
    await import("./call-engine-setup");
    const onMute = mockAddListener.mock.calls.find(args => args[0] === "onNativeMicrophoneMute")?.[1];
    if (!onMute) throw new Error("Missing native microphone listener");
    onMute({ callId: "older", muted: true, peerId: "older-peer" });
    expect(getMicrophoneMutedForCall).not.toHaveBeenCalled();
    getMicrophoneMutedForCall.mockResolvedValueOnce(true);
    onMute({ callId: call.callId, muted: false, peerId: "obsolete-peer" });
    await vi.waitFor(() => expect(mockCallStore.audioMuted).toBe(true));
    expect(getMicrophoneMutedForCall).toHaveBeenCalledExactlyOnceWith("active");
    expect(setMicrophoneMutedForCall).not.toHaveBeenCalled();
    expect(call.setMicrophoneMuted).not.toHaveBeenCalled();
  });

  it("reads a subsequent native change after an outstanding button acknowledgement", async () => {
    const { call, setMicrophoneMutedForCall, getMicrophoneMutedForCall } = setup();
    const ack = Promise.withResolvers<boolean>();
    setMicrophoneMutedForCall.mockReturnValueOnce(ack.promise);
    const pending = toggleMute();
    const read = syncAndroidMicrophone(call as unknown as Parameters<typeof syncAndroidMicrophone>[0]);
    expect(getMicrophoneMutedForCall).not.toHaveBeenCalled();
    ack.resolve(true);
    await Promise.all([pending, read]);
    expect(getMicrophoneMutedForCall).toHaveBeenCalledWith("active");
    expect(mockCallStore.audioMuted).toBe(false);
  });

  it("cannot unmute the physical microphone while the call is on hold", async () => {
    const { call, setMicrophoneMutedForCall } = setup();
    call.isRemoteOnHold = () => true;
    mockCallStore.audioMuted = true;
    await toggleMute();
    expect(setMicrophoneMutedForCall).not.toHaveBeenCalled();
    expect(mockCallStore.audioMuted).toBe(true);
  });

  it("ignores a non-boolean acknowledgement from an incompatible native build", async () => {
    const { setMicrophoneMutedForCall, feed } = setup();
    setMicrophoneMutedForCall.mockResolvedValue(undefined as unknown as boolean);
    await toggleMute();
    expect(mockCallStore.audioMuted).toBe(false);
    expect(feed.setAudioVideoMuted).not.toHaveBeenCalled();
  });

  it("ignores an acknowledgement for a call that has already ended", async () => {
    const { feed, setMicrophoneMutedForCall } = setup();
    const ack = Promise.withResolvers<boolean>();
    setMicrophoneMutedForCall.mockReturnValueOnce(ack.promise);
    const pending = toggleMute();
    mockCallStore.matrixCall = { callId: "next" };
    ack.resolve(true);
    await pending;
    expect(feed.setAudioVideoMuted).not.toHaveBeenCalled();
    expect(mockCallStore.audioMuted).toBe(false);
  });
});
