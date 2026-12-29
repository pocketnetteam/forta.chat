import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  callPocketnetRpc,
  configurePocketnetNodes,
  setPocketnetRpcRouter,
  unwrapRpcPayload,
} from "../node-rpc-client";
import { useConnectivity } from "@/shared/lib/connectivity";
import { resetNodeFailover } from "../node-failover";

const localRpc = vi.fn(async (method: string) => {
  if (method === "getnodeinfo") return { height: 42 };
  return [];
});

vi.mock("../local-node", () => ({
  getSharedLocalNodeProxy: () => ({
    rpc: (...args: unknown[]) => localRpc(...(args as [string])),
  }),
}));

describe("callPocketnetRpc local routing", () => {
  beforeEach(() => {
    resetNodeFailover();
    setPocketnetRpcRouter(null);
    configurePocketnetNodes(["https://1.pocketnet.app:8899"]);
    localRpc.mockReset();
    localRpc.mockImplementation(async (method: string) => {
      if (method === "getnodeinfo") return { height: 42 };
      return [];
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("uses Local Node Proxy when router.shouldUseLocal", async () => {
    setPocketnetRpcRouter({
      shouldUseLocal: () => true,
      allowLocalFallback: () => false,
      gatewayBaseUrls: () => ["https://1.pocketnet.app:8899"],
    });
    const envelope = await callPocketnetRpc<{ height: number }>({
      method: "getnodeinfo",
    });
    expect(unwrapRpcPayload(envelope)).toEqual({ height: 42 });
    expect(localRpc).toHaveBeenCalled();
  });

  it("does not fan out to gateways when local requests are interrupted offline", async () => {
    localRpc.mockRejectedValue({ code: -1, message: "cancelled" });
    setPocketnetRpcRouter({
      shouldUseLocal: () => true,
      allowLocalFallback: () => false,
      gatewayBaseUrls: () => ["https://1.pocketnet.app:8899"],
    });
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    const { isOnline } = useConnectivity();
    const previous = isOnline.value;
    try {
      isOnline.value = false;
      await expect(callPocketnetRpc({ method: "getnodeinfo" })).rejects.toMatchObject({ code: -1 });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      isOnline.value = previous;
      vi.unstubAllGlobals();
    }
  });

  it("falls back to gateways when Local mode fails", async () => {
    localRpc.mockRejectedValue({ code: -1, message: "nolocalnodes" });
    setPocketnetRpcRouter({
      shouldUseLocal: () => true,
      allowLocalFallback: () => false,
      gatewayBaseUrls: () => ["https://1.pocketnet.app:8899"],
    });
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { height: 77 } }),
    }));
    vi.stubGlobal("fetch", fetchImpl);

    const envelope = await callPocketnetRpc<{ height: number }>({
      method: "getnodeinfo",
    });
    expect(unwrapRpcPayload(envelope).height).toBe(77);
    expect(fetchImpl).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("falls back to Local in auto when gateways fail", async () => {
    setPocketnetRpcRouter({
      shouldUseLocal: () => false,
      allowLocalFallback: () => true,
      gatewayBaseUrls: () => ["https://1.pocketnet.app:8899"],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const envelope = await callPocketnetRpc<{ height: number }>({
      method: "getnodeinfo",
    });
    expect(unwrapRpcPayload(envelope)).toEqual({ height: 42 });
    vi.unstubAllGlobals();
  });

  it("does not use Local when gatewaysOnly", async () => {
    setPocketnetRpcRouter({
      shouldUseLocal: () => true,
      allowLocalFallback: () => true,
      gatewayBaseUrls: () => ["https://1.pocketnet.app:8899"],
    });
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { height: 9 } }),
    }));
    vi.stubGlobal("fetch", fetchImpl);
    const envelope = await callPocketnetRpc<{ height: number }>({
      method: "getnodeinfo",
      gatewaysOnly: true,
    });
    expect(unwrapRpcPayload(envelope).height).toBe(9);
    expect(fetchImpl).toHaveBeenCalled();
    expect(localRpc).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
