import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectivityChange, ConnectionType } from "@/shared/lib/connectivity";
import { LocalNodeProxy } from "./facade";
import { LOCAL_NODE_CONSTANTS as C } from "./constants";

const online = { value: true };
const listeners = new Set<(change: ConnectivityChange) => void>();
vi.mock("@/shared/lib/connectivity", () => ({
  useConnectivity: () => ({ isOnline: online }),
  onConnectivityChange: (listener: (change: ConnectivityChange) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

function change(type: ConnectionType, previousType: ConnectionType): void {
  const previousConnected = online.value;
  online.value = type !== "none";
  for (const listener of listeners) {
    listener({ type, previousType, previousConnected, connected: online.value });
  }
}

const ok = (result: unknown): Response => ({ ok: true, json: async () => ({ result }) }) as Response;

describe("local requests across network changes", () => {
  const fetchImpl = vi.fn<typeof fetch>();
  let proxy: LocalNodeProxy;

  beforeEach(() => {
    vi.useFakeTimers();
    online.value = true;
    fetchImpl.mockReset().mockResolvedValue(ok({ height: 123 }));
    vi.stubGlobal("fetch", fetchImpl);
    proxy = new LocalNodeProxy();
  });

  afterEach(async () => {
    await proxy.destroy();
    expect(listeners.size).toBe(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("runs a simulated day of minute polls, concurrent callers and 144 reconnects", async () => {
    let count = 0;
    for (let minute = 0; minute < 1440; minute++) {
      if (minute % 10 === 0) {
        change("none", "wifi");
        expect(await proxy.ping()).toBe(false);
        change("wifi", "none");
        expect(fetchImpl).toHaveBeenCalledTimes(count);
        count += C.MIN_NODES_COUNT;
      } else {
        count++;
      }
      const reads = Array.from({ length: 5 }, () => proxy.rpc("getnodeinfo"));
      await Promise.all(reads);
      expect(fetchImpl).toHaveBeenCalledTimes(count);
      expect(listeners.size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
    }
    expect(count).toBe(1728);
  });

  it("ignores a stale response and releases timers on handover without replaying it", async () => {
    await proxy.ping();
    let finish!: (response: Response) => void;
    fetchImpl.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = proxy.rpc("getuserprofile", ["A"]);
    await vi.advanceTimersByTimeAsync(0);
    const signal = fetchImpl.mock.calls.at(-1)?.[1]?.signal;
    change("cellular", "wifi");
    await expect(first).rejects.toMatchObject({ message: "cancelled" });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await proxy.ping();
    fetchImpl.mockResolvedValueOnce(ok("fresh"));
    await expect(proxy.rpc("getuserprofile", ["A"])).resolves.toBe("fresh");
    finish(ok("stale"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(proxy.rpc("getuserprofile", ["A"])).resolves.toBe("fresh");
    expect(fetchImpl).toHaveBeenCalledTimes(C.MIN_NODES_COUNT * 2 + 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows an already submitted transaction to complete across handover", async () => {
    await proxy.ping();
    let finish!: (response: Response) => void;
    fetchImpl.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const tx = proxy.rpc("sendrawtransaction", ["test"]);
    await vi.advanceTimersByTimeAsync(0);
    change("cellular", "wifi");
    finish(ok("id"));
    await expect(tx).resolves.toBe("id");
    expect(fetchImpl).toHaveBeenCalledTimes(C.MIN_NODES_COUNT + 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
