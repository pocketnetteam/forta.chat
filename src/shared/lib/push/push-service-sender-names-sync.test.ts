import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The native notification builder names a sender from a cache the app fills.
 * A start asks for it up to three times within seconds, and each time the
 * names of the whole account were collected in one go and sent again.
 */

const cacheSenderNames = vi.fn();

vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: {} }));
vi.mock('@/shared/lib/platform', () => ({ isNative: true, isIOS: false }));
vi.mock('./push-data-plugin', () => ({ PushData: { cacheSenderNames } }));
vi.mock('@/shared/lib/i18n', () => ({ tRaw: (k: string) => k }));

const freshService = async () => {
  vi.resetModules();
  return (await import('./push-service')).pushService;
};
const sent = () => cacheSenderNames.mock.calls.map(([options]) => options.senders);

describe('PushService.syncSenderNamesToNative', () => {
  beforeEach(() => {
    cacheSenderNames.mockReset().mockResolvedValue(undefined);
  });

  it('sends every name once, then only the new and changed ones', async () => {
    const service = await freshService();
    let names: Record<string, string> = { '@a:s': 'Alice', '@b:s': 'Bob' };
    service.setAllSenderNamesGetter(async () => names);

    await service.syncSenderNamesToNative();
    await service.syncSenderNamesToNative();
    names = { '@a:s': 'Alice', '@b:s': 'Bobby', '@c:s': 'Carol' };
    await service.syncSenderNamesToNative();

    expect(sent()).toEqual([
      { '@a:s': 'Alice', '@b:s': 'Bob' },
      { '@b:s': 'Bobby', '@c:s': 'Carol' },
    ]);
  });

  it('calls that arrive during a pass share one more pass, which sees the newest names', async () => {
    const service = await freshService();
    let release = () => {};
    const getter = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ '@a:s': 'Alice' }); }))
      .mockResolvedValue({ '@a:s': 'Alice', '@b:s': 'Bob' });
    service.setAllSenderNamesGetter(getter);

    const calls = [service.syncSenderNamesToNative(), service.syncSenderNamesToNative(), service.syncSenderNamesToNative()];
    release();
    await Promise.all(calls);

    expect(getter).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual([{ '@a:s': 'Alice' }, { '@b:s': 'Bob' }]);
  });

  it('sends again what native did not take, and a failed pass does not end the later ones', async () => {
    const service = await freshService();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getter = vi.fn().mockRejectedValueOnce(new Error('no client')).mockResolvedValue({ '@a:s': 'Alice' });
    service.setAllSenderNamesGetter(getter);
    cacheSenderNames.mockRejectedValueOnce(new Error('bridge'));

    await service.syncSenderNamesToNative();
    await service.syncSenderNamesToNative();
    await service.syncSenderNamesToNative();

    expect(sent()).toEqual([{ '@a:s': 'Alice' }, { '@a:s': 'Alice' }]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  // A hidden chat: native was told to forget its name, and has to hear it again when the chat is back.
  it('sends a name again that had gone in between', async () => {
    const service = await freshService();
    let names: Record<string, string> = { '@a:s': 'Alice', '@b:s': 'Bob' };
    service.setAllSenderNamesGetter(async () => names);
    await service.syncSenderNamesToNative();
    names = { '@a:s': 'Alice' };
    await service.syncSenderNamesToNative();
    names = { '@a:s': 'Alice', '@b:s': 'Bob' };
    await service.syncSenderNamesToNative();
    expect(sent()).toEqual([{ '@a:s': 'Alice', '@b:s': 'Bob' }, { '@b:s': 'Bob' }]);
  });

  it('does nothing while nobody can name the senders', async () => {
    const service = await freshService();
    await service.syncSenderNamesToNative();
    service.setAllSenderNamesGetter(() => ({}));
    await service.syncSenderNamesToNative();
    expect(cacheSenderNames).not.toHaveBeenCalled();
  });
});
