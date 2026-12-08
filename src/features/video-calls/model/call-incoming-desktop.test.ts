// @vitest-environment happy-dom
import type { MatrixCall } from 'matrix-js-sdk-bastyon/lib/webrtc/call';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElectronApiMock } from '@/shared/lib/platform/create-electron-api-mock';
import { mockCallStore, mockSetActiveCall, resetCallServiceHarness } from './call-service.harness';

vi.mock('./call-events', () => ({ wireCallEvents: vi.fn(), unwireCallEvents: vi.fn() }));

const show = vi.fn();

function invite(callId: string, state = 'ringing') {
  return {
    callId, roomId: '!room:example.org', type: 'voice', state,
    on: vi.fn(), off: vi.fn(), reject: vi.fn(),
    getOpponentMember: () => ({ userId: '@peer:example.org' }),
  } as unknown as MatrixCall;
}

describe('desktop incoming call window', () => {
  beforeAll(() => {
    vi.doMock('@/shared/lib/platform', async (importOriginal) => ({
      ...await importOriginal<typeof import('@/shared/lib/platform')>(),
      isNative: false, isAndroid: false, isIOS: false,
    }));
  });

  beforeEach(async () => {
    window.electronAPI = createElectronApiMock({ show });
    await resetCallServiceHarness();
  });

  afterEach(async () => {
    (await import('./call-timers')).clearIncomingTimeout();
    (await import('./incoming-call-dedup')).__resetIncomingCallDedupForTests();
    localStorage.removeItem('forta-chat:incoming_calls_enabled');
    delete window.electronAPI;
    vi.restoreAllMocks();
  });

  it.each([
    ['hidden', false],
    ['visible', false],
    // A minimized BrowserWindow on macOS can report both visible and focused.
    ['visible', true],
  ] as const)('reveals once when the renderer reports visibility %s, focus %s', async (visibility, focused) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility);
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
    const { handleIncomingCall } = await import('./call-incoming');
    const call = invite(`desktop-${visibility}-${focused}`);
    await handleIncomingCall(call);
    await handleIncomingCall(call);
    expect(mockSetActiveCall).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith("incoming-call");
  });

  it.each(['disabled', 'expired', 'busy'] as const)('does not reveal a window for a %s invite', async (reason) => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    if (reason === 'disabled') localStorage.setItem('forta-chat:incoming_calls_enabled', 'false');
    if (reason === 'busy') mockCallStore.hasLiveCall = true;
    const { handleIncomingCall } = await import('./call-incoming');
    await handleIncomingCall(invite(reason, reason === 'expired' ? 'ended' : 'ringing'));
    expect(mockSetActiveCall).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });
});
