// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  mockCallStore,
} from './call-service.harness';

// Regression: a fresh getUserMedia track starts enabled and the SDK mutes by
// disabling the track, so switching the mic (or camera) while muted put the
// user back on air while the button still said "muted".
describe('device switch keeps the mute state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setup(kind: 'audio' | 'video', muted: boolean) {
    const newTrack = { kind, enabled: true, stop: vi.fn() };
    const replaceTrack = vi.fn().mockResolvedValue(undefined);
    const oldTrack = { kind, enabled: !muted, stop: vi.fn() };
    const localStream = {
      getAudioTracks: () => (kind === 'audio' ? [oldTrack] : []),
      getVideoTracks: () => (kind === 'video' ? [oldTrack] : []),
      removeTrack: vi.fn(),
      addTrack: vi.fn(),
    };
    mockCallStore.matrixCall = {
      isRemoteOnHold: () => false,
      isMicrophoneMuted: vi.fn(() => kind === 'audio' && muted),
      isLocalVideoMuted: vi.fn(() => kind === 'video' && muted),
      peerConn: { getSenders: () => [{ track: oldTrack, replaceTrack }] },
      localUsermediaStream: localStream,
      getFeeds: () => [],
      getLocalFeeds: () => [],
      getRemoteFeeds: () => [],
    };
    const stream = {
      getAudioTracks: () => (kind === 'audio' ? [newTrack] : []),
      getVideoTracks: () => (kind === 'video' ? [newTrack] : []),
      getTracks: () => [newTrack],
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    return { newTrack, replaceTrack };
  }

  it('a muted mic stays muted on the new device', async () => {
    const { newTrack, replaceTrack } = setup('audio', true);
    const { useCallService } = await import('./call-service');
    await useCallService().setAudioDevice('mic-2');
    expect(replaceTrack).toHaveBeenCalledWith(newTrack);
    expect(newTrack.enabled).toBe(false);
  });

  // Review 2026-10-08 (TS4): a mute pressed while replaceTrack ran disabled
  // the old track, and the new track, enabled before the await, went live.
  it('a mute pressed during the switch holds on the new mic', async () => {
    const { newTrack, replaceTrack } = setup('audio', false);
    const call = mockCallStore.matrixCall as { isMicrophoneMuted: ReturnType<typeof vi.fn> };
    replaceTrack.mockImplementationOnce(async () => {
      call.isMicrophoneMuted.mockReturnValue(true);
    });
    const { useCallService } = await import('./call-service');
    await useCallService().setAudioDevice('mic-2');
    expect(newTrack.enabled).toBe(false);
  });

  it('a camera turned off during the switch stays off on the new camera', async () => {
    const { newTrack, replaceTrack } = setup('video', false);
    const call = mockCallStore.matrixCall as { isLocalVideoMuted: ReturnType<typeof vi.fn> };
    replaceTrack.mockImplementationOnce(async () => {
      call.isLocalVideoMuted.mockReturnValue(true);
    });
    const { useCallService } = await import('./call-service');
    await useCallService().setVideoDevice('cam-2');
    expect(newTrack.enabled).toBe(false);
  });

  it('releases a switched camera when the call ends during sender replacement', async () => {
    const { newTrack, replaceTrack } = setup('video', false);
    replaceTrack.mockImplementationOnce(async () => { mockCallStore.matrixCall = null; });
    const { setVideoDevice } = await import('./call-media');
    await setVideoDevice('cam-2');
    expect(newTrack.stop).toHaveBeenCalledTimes(1);
    expect(mockCallStore.setLocalStream).not.toHaveBeenCalled();
  });

  it('releases the new camera if the sender rejects the replacement', async () => {
    const { newTrack, replaceTrack } = setup('video', false);
    replaceTrack.mockRejectedValueOnce(new Error('closed sender'));
    const { setVideoDevice } = await import('./call-media');
    await setVideoDevice('cam-2');
    expect(newTrack.stop).toHaveBeenCalledTimes(1);
    expect(mockCallStore.setLocalStream).not.toHaveBeenCalled();
  });

  it('a live mic stays live on the new device', async () => {
    const { newTrack } = setup('audio', false);
    const { useCallService } = await import('./call-service');
    await useCallService().setAudioDevice('mic-2');
    expect(newTrack.enabled).toBe(true);
  });

  it.each([true, false])('does not open native capture for a browser device ID (muted=%s)', async muted => {
    const { replaceTrack } = setup('video', muted);
    const call = mockCallStore.matrixCall as { peerConn: object };
    const getUserMediaForCall = vi.fn();
    call.peerConn = { ...call.peerConn, getUserMediaForCall };
    const { setVideoDevice } = await import('./call-media');
    await setVideoDevice('browser-device-id');
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(getUserMediaForCall).not.toHaveBeenCalled();
    expect(replaceTrack).not.toHaveBeenCalled();
  });

  it('a camera turned off stays off on the new device', async () => {
    const { newTrack, replaceTrack } = setup('video', true);
    const { useCallService } = await import('./call-service');
    await useCallService().setVideoDevice('cam-2');
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ video: { deviceId: { exact: 'cam-2' } } });
    expect(replaceTrack).toHaveBeenCalledWith(newTrack);
    expect(newTrack.enabled).toBe(false);
  });
});

describe('camera controls during a voice call', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCallStore.activeCall = { type: 'voice' };
    mockCallStore.videoMuted = true;
  });

  function pendingMute() {
    let resolve!: (muted: boolean) => void;
    const result = new Promise<boolean>(done => { resolve = done; });
    return { result, resolve };
  }

  it('retries enabling the camera on the next tap after the SDK refused it', async () => {
    const { toggleCamera } = await import('./call-media');
    const setLocalVideoMuted = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockCallStore.matrixCall = { setLocalVideoMuted };
    await toggleCamera();
    expect(mockCallStore.videoMuted).toBe(true);
    expect(mockCallStore.setActiveCall).not.toHaveBeenCalled();
    await toggleCamera();
    expect(setLocalVideoMuted.mock.calls).toEqual([[false], [false]]);
    expect(mockCallStore.videoMuted).toBe(false);
    expect(mockCallStore.setActiveCall).toHaveBeenCalledWith({ type: 'video' });
  });

  it('reports the actual muted state to the native screen after refusal or exception', async () => {
    const { setLocalVideoMuted } = await import('./call-media');
    mockCallStore.matrixCall = {
      setLocalVideoMuted: vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('busy')),
      isLocalVideoMuted: () => true,
    };
    expect(await setLocalVideoMuted(false)).toBe(true);
    expect(await setLocalVideoMuted(false)).toBe(true);
    expect(mockCallStore.videoMuted).toBe(true);
    expect(mockCallStore.setActiveCall).not.toHaveBeenCalled();
  });

  it('allows the next call to switch camera while the preceding call still awaits capture', async () => {
    const { toggleCamera } = await import('./call-media');
    const old = pendingMute();
    const first = { setLocalVideoMuted: vi.fn(() => old.result) };
    mockCallStore.matrixCall = first;
    const previous = toggleCamera();
    const next = { setLocalVideoMuted: vi.fn(async () => true) };
    mockCallStore.matrixCall = next;
    await toggleCamera();
    old.resolve(false);
    await previous;
    expect(next.setLocalVideoMuted).toHaveBeenCalledWith(false);
    expect(mockCallStore.videoMuted).toBe(true);
    expect(mockCallStore.setActiveCall).not.toHaveBeenCalled();
  });

  it('orders native on/off commands while an upgrade awaits camera access', async () => {
    const { setLocalVideoMuted } = await import('./call-media');
    const pending = pendingMute();
    const apply = vi.fn().mockReturnValueOnce(pending.result).mockResolvedValueOnce(true);
    mockCallStore.matrixCall = { setLocalVideoMuted: apply };
    const enabling = setLocalVideoMuted(false);
    const disabling = setLocalVideoMuted(true);
    const callsWhilePending = apply.mock.calls.length;
    pending.resolve(false);
    expect(await enabling).toBe(false);
    expect(await disabling).toBe(true);
    expect(callsWhilePending).toBe(1);
    expect(mockCallStore.videoMuted).toBe(true);
  });

  it('ignores the late result and queued native command after hangup', async () => {
    const { setLocalVideoMuted } = await import('./call-media');
    const pending = pendingMute();
    const call = { state: 'connected', setLocalVideoMuted: vi.fn(() => pending.result) };
    mockCallStore.matrixCall = call;
    const enabling = setLocalVideoMuted(false);
    const disabling = setLocalVideoMuted(true);
    call.state = 'ended';
    pending.resolve(false);
    expect(await enabling).toBeUndefined();
    expect(await disabling).toBeUndefined();
    expect(call.setLocalVideoMuted).toHaveBeenCalledTimes(1);
    expect(mockCallStore.setActiveCall).not.toHaveBeenCalled();
    expect(mockCallStore.setLocalStream).not.toHaveBeenCalled();
  });
});
