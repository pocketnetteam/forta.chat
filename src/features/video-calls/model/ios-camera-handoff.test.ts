import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatrixCall } from 'matrix-js-sdk-bastyon/lib/webrtc/call';
const { currentStore } = vi.hoisted(() => ({ currentStore: {
  matrixCall: null as MatrixCall | null, activeCall: { direction: 'outgoing', type: 'video' }, videoMuted: true,
} }));
vi.mock('@/entities/call', () => ({ useCallStore: () => currentStore }));
vi.mock('@/entities/matrix', () => ({ getMatrixClientService: () => ({}) }));
vi.mock('@/shared/lib/platform', () => ({ isIOS: true, isNative: true, isAndroid: false }));
vi.mock('@/shared/lib/native-webrtc', () => ({ NativeWebRTC: {} }));
vi.mock('./call-feeds', () => ({ updateFeeds: vi.fn() }));
import { beginCameraCommand, confirmFreshCamera, expectsMicrophone } from './ios-camera-handoff';

function setup() {
  const mic = { kind: 'audio', readyState: 'live', enabled: true, muted: false } as MediaStreamTrack;
  const video = { kind: 'video', readyState: 'live', enabled: true, muted: false, getSettings: () => ({}) } as MediaStreamTrack;
  const sender = { track: mic };
  const videoSender = { track: video };
  const getSenders = vi.fn(() => [sender, videoSender]);
  const call = {
    state: 'connected', peerConn: { getSenders }, localUsermediaStream: {
      getAudioTracks: () => [mic], getVideoTracks: () => [video],
    }, isMicrophoneMuted: vi.fn(() => false), isRemoteOnHold: vi.fn(() => false), isLocalOnHold: vi.fn(() => false),
  };
  const owner = call as unknown as MatrixCall;
  const current = vi.fn(() => true);
  const check = vi.fn(async () => true);
  const adopt = beginCameraCommand(owner);
  return { call, owner, mic, video, sender, current, check, adopt, confirm: () => confirmFreshCamera(owner, current, check) };
}

describe('camera capture and the current iOS audio owner', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it('only a successful user camera button can issue a receipt; off invalidates the previous one', async () => {
    const { toggleCamera, setLocalVideoMuted } = await import('./call-media');
    const h = setup(); currentStore.matrixCall = h.owner; currentStore.videoMuted = true;
    vi.stubGlobal('localStorage', { getItem: () => null });
    Object.assign(h.call, { setLocalVideoMuted: vi.fn(async (mute: boolean, adopted?: typeof h.adopt) => {
      if (!mute) adopted?.(h.video, h.mic);
      return mute;
    }) });
    await toggleCamera(); expect(await h.confirm()).toBe(true);
    await toggleCamera(); await setLocalVideoMuted(false); expect(await h.confirm()).toBe(false);
    await toggleCamera(); await toggleCamera(); await toggleCamera(); expect(await h.confirm()).toBe(false);
  });
  it('accepts one native handoff for fresh adoption in this UI command', async () => {
    const h = setup(); h.adopt(h.video, h.mic);
    expect(await h.confirm()).toBe(true);
    expect(await h.confirm()).toBe(false);
  });
  it('rejects stale commands, missing adoption, another sender, mute, hold and a late owner change', async () => {
    const h = setup(); const latest = beginCameraCommand(h.owner);
    h.adopt(h.video, h.mic); expect(await h.confirm()).toBe(false);
    const valid = setup(); valid.adopt(valid.video, valid.mic); valid.sender.track = valid.video;
    expect(await valid.confirm()).toBe(false);
    const replaced = setup(); replaced.adopt(replaced.video, replaced.mic);
    replaced.call.peerConn.getSenders.mockReturnValue([{ track: replaced.mic }, { track: replaced.video }]);
    expect(await replaced.confirm()).toBe(false);
    const peer = setup(); peer.adopt(peer.video, peer.mic); peer.call.peerConn = { ...peer.call.peerConn };
    expect(await peer.confirm()).toBe(false);
    for (const deliberate of ['isMicrophoneMuted', 'isRemoteOnHold', 'isLocalOnHold'] as const) {
      const s = setup(); s.adopt(s.video, s.mic); s.call[deliberate].mockReturnValue(true);
      expect(expectsMicrophone(s.owner)).toBe(false); expect(await s.confirm()).toBe(false);
    }
    latest(h.video, h.mic); const other = setup(); other.adopt(other.video, other.mic);
    other.check.mockImplementation(async () => { other.current.mockReturnValue(false); return true; });
    expect(await other.confirm()).toBe(false);
  });
  it('falls back after the observed capture interval or when native confirmation is unavailable', async () => {
    vi.useFakeTimers(); const h = setup(); h.adopt(h.video, h.mic);
    vi.advanceTimersByTime(1100); expect(await h.confirm()).toBe(false);
    const s = setup(); s.adopt(s.video, s.mic); s.check.mockRejectedValue(new Error('bridge unavailable'));
    expect(await s.confirm()).toBe(false);
    const t = setup(); t.adopt(t.video, t.mic); t.check.mockImplementation(() => new Promise(() => {}));
    const blocked = t.confirm(); await vi.advanceTimersByTimeAsync(1000); expect(await blocked).toBe(false);
  });
});
