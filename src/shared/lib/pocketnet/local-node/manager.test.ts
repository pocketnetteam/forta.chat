import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalNodeCatalogStore } from "./catalog-store";
import { LOCAL_NODE_CONSTANTS as C } from "./constants";
import { LocalNodeProxy } from "./facade";
import { LocalNodeManager } from "./manager";
import { getTrustSeeds } from "./seeds";
import { localNodeRequest } from "./transport";
import type { TransportRequest } from "./types";

vi.mock("./transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./transport")>()),
  localNodeRequest: vi.fn(),
}));

const request = vi.mocked(localNodeRequest);
const healthy = { result: { lastblock: { height: 123 }, chain: "main" } };
const down = { code: 408, message: "timeout" };
const method = (req: TransportRequest): string => (req.body as { method: string }).method;

describe("local HTTP node lifecycle", () => {
  let store: LocalNodeCatalogStore;
  let manager: LocalNodeManager;
  let proxy: LocalNodeProxy;

  beforeEach(() => {
    vi.useFakeTimers();
    request.mockReset().mockResolvedValue(healthy);
    store = new LocalNodeCatalogStore({ memoryOnly: true });
    manager = new LocalNodeManager({ store });
    proxy = new LocalNodeProxy({ store });
  });

  afterEach(async () => {
    await proxy.destroy();
    await manager.destroy();
    vi.useRealTimers();
  });

  it("recovers on demand after a failed start without hammering seeds during cooldown", async () => {
    request.mockRejectedValue(down);
    await manager.init();
    expect(manager.isReady()).toBe(false);
    const count = request.mock.calls.length;
    expect(count).toBeGreaterThan(0);
    await Promise.all(Array.from({ length: 100 }, () => manager.ensureActive()));
    expect(request).toHaveBeenCalledTimes(count);

    request.mockResolvedValue(healthy);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(request).toHaveBeenCalledTimes(count);
    await manager.ensureActive();
    expect(manager.isReady()).toBe(true);
    expect(request).toHaveBeenCalledTimes(count + C.MIN_NODES_COUNT);
  });

  it("shares the wait and stops all timers when destroyed mid-probe", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    request.mockReturnValue(pending);
    const pings = Array.from({ length: 100 }, () => proxy.ping(4_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    expect(request).toHaveBeenCalledTimes(C.MIN_NODES_COUNT);
    await proxy.destroy();
    finish(healthy);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect((await Promise.all(pings)).some(Boolean)).toBe(false);
    expect(request).toHaveBeenCalledTimes(C.MIN_NODES_COUNT);
  });

  it("serves RPC on the first healthy seed and reuses its getnodeinfo response", async () => {
    request.mockImplementation(async (req) => {
      if (method(req) !== "getnodeinfo") return { result: ["profile"] };
      if (req.url.includes(getTrustSeeds()[0].host)) return healthy;
      return new Promise(() => undefined);
    });
    const results = Promise.all([proxy.rpc("getuserprofile"), proxy.rpc("getnodeinfo")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.filter(([r]) => method(r) === "getuserprofile")).toHaveLength(1);
    await expect(results).resolves.toEqual([["profile"], healthy.result]);
    expect(request).toHaveBeenCalledTimes(C.MIN_NODES_COUNT + 1);
  });

  it("does not keep launching new batches after the boot offer expires", async () => {
    request.mockImplementation(() => new Promise((_, reject) => {
      setTimeout(() => reject(down), C.HEALTH_TIMEOUT_MS);
    }));
    const ping = proxy.ping(4_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(ping).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(C.HEALTH_TIMEOUT_MS);
    expect(request).toHaveBeenCalledTimes(C.MIN_NODES_COUNT);
    expect(vi.getTimerCount()).toBe(0);
    request.mockResolvedValue(healthy);
    await expect(proxy.ping()).resolves.toBe(true);
  });

  it("refreshes stale routes even if repeated UI pings kept touching the facade", async () => {
    await proxy.ping();
    for (let minute = 1; minute < 5; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await proxy.ping()).toBe(true);
    }
    expect(request).toHaveBeenCalledTimes(C.MIN_NODES_COUNT);
    request.mockRejectedValue(down);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(proxy.ping()).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no scheduled work after a day idle", async () => {
    await manager.init();
    const count = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(request).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
    expect(manager.isReady()).toBe(false);
  });

  it("does not accept an empty, wrong-chain or obsolete node", async () => {
    request.mockResolvedValueOnce({ result: null })
      .mockResolvedValueOnce({ result: { height: 1, chain: "test" } })
      .mockResolvedValueOnce({ result: { height: 1, version: "0.22.0" } })
      .mockResolvedValue({ result: {} });
    await manager.init();
    expect(manager.canuseNodes()).toHaveLength(0);
  });

  it("demotes only after repeated transport failures, never on a JSON-RPC error", async () => {
    await manager.init();
    const node = manager.canuseNodes()[0];
    const rpc = () => manager.requestRpc(node, "getuserprofile");
    request.mockRejectedValue(down);
    await expect(rpc()).rejects.toMatchObject(down);
    request.mockResolvedValueOnce({ error: down });
    await expect(rpc()).rejects.toMatchObject(down);
    await expect(rpc()).rejects.toMatchObject(down);
    expect(node.canuse).toBe(true);
    await expect(rpc()).rejects.toMatchObject(down);
    expect(node.canuse).toBe(false);
  });

  it("shares and throttles discovery, stores only live peers and caps the catalog", async () => {
    await manager.init();
    const seeds = getTrustSeeds().length;
    let round = 0;
    request.mockImplementation(async (req) => {
      if (method(req) === "getpeerinfo") {
        round++;
        return { result: Array.from({ length: 5 }, (_, i) => ({ addr: `203.0.${round}.${i}:37070` })) };
      }
      if (req.url.includes(".0:")) throw down;
      return healthy;
    });
    await Promise.all(Array.from({ length: 20 }, () => manager.discoverPeers()));
    await manager.discoverPeers();
    expect(round).toBe(1);
    expect(manager.nodes).toHaveLength(seeds + 4);
    await vi.advanceTimersByTimeAsync(C.PEERNODES_CHECK_MS);
    await manager.init();
    await manager.discoverPeers();
    expect(manager.nodes).toHaveLength(seeds + C.STORE_RELOAD_LIMIT);
    expect(await store.list()).toHaveLength(C.STORE_RELOAD_LIMIT);
  });
});
