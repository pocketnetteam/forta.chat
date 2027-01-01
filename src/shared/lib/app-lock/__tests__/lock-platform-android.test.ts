// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ticket: null as string | null, seen: [] as string[], derive: vi.fn(), keepOnlyKey: vi.fn(),
}));
vi.mock("@/shared/lib/platform", () => ({ isAndroid: true, getElectronAPI: () => undefined }));
vi.mock("../lock-plugin", () => ({
  AppLock: {
    putTicket: async ({ ticket }: { ticket: string }) => {
      h.seen.push(ticket);
      h.ticket = ticket;
    },
    takeTicket: async () => {
      const { ticket } = h;
      h.ticket = null;
      return { ticket };
    },
    derive: h.derive,
    createKey: async () => ({ id: "k1", rounds: 40 }),
    keepOnlyKey: h.keepOnlyKey,
    renewStorage: async () => ({ accepted: true }),
    away: async () => ({ ms: 1234 }),
    isCallWaiting: async () => ({ waiting: true }),
    clock: async () => ({ now: 5, boot: 7 }),
  },
}));

import { DeviceKeyLostError } from "@/shared/lib/vault/device-key";
import { lockPlatform } from "../lock-platform";

const TICKET = JSON.stringify({ ticket: "the opened keys", share: null });

beforeEach(() => {
  sessionStorage.clear();
  Object.assign(h, { ticket: null, seen: [] });
  h.derive.mockReset();
});

describe("the opened keys on their way over a restart of the page", () => {
  it("arrive once, and nobody who watches the bridge can read them", async () => {
    expect(await lockPlatform.putTicket(TICKET)).toBe(true);
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]).not.toContain("opened keys");
    expect(atob(h.seen[0].replace(/[^A-Za-z0-9+/=]/g, ""))).not.toContain("opened keys");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(h.seen[0]);

    expect(await lockPlatform.takeTicket()).toBe(TICKET);
    expect(sessionStorage).toHaveLength(0);
    expect(await lockPlatform.takeTicket()).toBeNull();
  });

  it("are nothing without the other half", async () => {
    await lockPlatform.putTicket(TICKET);
    sessionStorage.clear(); // the app was closed: a new page
    expect(await lockPlatform.takeTicket()).toBeNull();
    expect(h.ticket).toBeNull(); // and what is left is thrown away
  });

  it("do not open with the key of another restart", async () => {
    await lockPlatform.putTicket(TICKET);
    const old = h.ticket;
    await lockPlatform.putTicket(TICKET);
    h.ticket = old;
    expect(await lockPlatform.takeTicket()).toBeNull();
    expect(sessionStorage).toHaveLength(0);
  });
});

describe("the hardware key", () => {
  const [keystore] = lockPlatform.deviceKeys;

  it("answers with bytes, each vault with a key of its own", async () => {
    h.derive.mockResolvedValue({ data: btoa("\x01\x02\x03") });
    const { id, rounds } = await keystore.create();
    expect([...(await keystore.derive(id, new Uint8Array([9]), rounds))]).toEqual([1, 2, 3]);
    expect(h.derive).toHaveBeenCalledWith({ id: "k1", data: btoa("\x09"), rounds: 40 });
    await keystore.keepOnly(id);
    await keystore.keepOnly(null);
    expect(h.keepOnlyKey.mock.calls).toEqual([[{ id: "k1" }], [{ id: null }]]);
  });

  it("says when it is gone, which is not the same as a wrong PIN or a moment's failure", async () => {
    h.derive.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "KEY_LOST" }));
    await expect(keystore.derive("k1", new Uint8Array([9]), 40)).rejects.toBeInstanceOf(DeviceKeyLostError);
    h.derive.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "KEYSTORE" }));
    await expect(keystore.derive("k1", new Uint8Array([9]), 40)).rejects.not.toBeInstanceOf(DeviceKeyLostError);
  });
});

it("Android measures absences and knows of a call that waits", async () => {
  expect(await lockPlatform.away()).toBe(1234);
  expect(await lockPlatform.isCallWaiting()).toBe(true);
});

it("Android can replace the files of localStorage", async () => {
  expect(await lockPlatform.renewStorage?.()).toBe(true);
});
