import { beforeEach, describe, expect, it, vi } from "vitest";
import { callGatewayOnce, gatewayCandidates } from "../gateway-call";
import { configurePocketnetNodes, setPocketnetRpcRouter } from "../node-rpc-client";
import { resetNodeFailover, rpcFetchWithFailover } from "../node-failover";

const GATEWAY = "https://1.pocketnet.app:8899";
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const respond = (status: number, json: unknown) =>
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => json } as Response);
const call = (more: { node?: string } = {}) =>
  callGatewayOnce(GATEWAY, { method: "sendrawtransaction", parameters: ["aa"], ...more }, 1000);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("callGatewayOnce", () => {
  it("returns the data and the node that gave them", async () => {
    respond(200, { result: "success", data: "abcd", node: "1.2.3.4:38081", time: {} });
    expect(await call()).toEqual({ kind: "data", data: "abcd", node: "1.2.3.4:38081" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${GATEWAY}/rpc/sendrawtransaction`);
    expect(JSON.parse(String(init.body))).toEqual({ method: "sendrawtransaction", parameters: ["aa"] });
  });

  it("asks for a certain node", async () => {
    respond(200, { data: [] });
    await call({ node: "1.2.3.4:38081" });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).options).toEqual({ node: "1.2.3.4:38081" });
  });

  it.each([
    ["a node's refusal", 500, { error: { error: { code: -26, message: "txn-mempool-conflict" }, code: -26, node: { key: "n:1" } }, code: 500 },
      { code: -26, message: "txn-mempool-conflict", node: "n:1" }],
    ["a node that did not answer the gateway", 408, { error: { error: "timeout", code: 408, node: { key: "n:1" } }, code: 408 },
      { code: 408, message: "timeout", node: "n:1" }],
    ["a gateway without nodes", 502, { error: { error: "node", code: 502, node: null }, code: 502 }, { code: 502, message: "node" }],
    ["the rate limit of the gateway", 500, { error: "iplimiter", code: 500 }, { code: 500, message: "iplimiter" }],
    // proxy16 passes a node's code on as HTTP status; 261 counts as "ok" there.
    ["an error with a status that looks fine", 261, { error: { error: { code: 261, message: "maturity" }, code: 261 }, code: 261 },
      { code: 261, message: "maturity" }],
  ])("keeps code and text of %s", async (_case, status, json, expected) => {
    respond(status, json);
    expect(await call()).toEqual({ kind: "error", node: undefined, ...expected });
  });

  it.each([
    ["the network fails", () => fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))],
    ["the answer is no JSON", () => fetchMock.mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }))],
    ["the answer is empty", () => respond(200, null)],
  ])("knows nothing when %s, and does not ask again", async (_case, fail) => {
    fail();
    expect(await call()).toEqual({ kind: "none" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up at the deadline, also while the body is on its way", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response);
    const answer = call();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toEqual({ kind: "none" });
    expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
  });
});

describe("gatewayCandidates", () => {
  const POOL = ["https://a.test", "https://b.test", "https://c.test"];

  beforeEach(() => {
    resetNodeFailover();
    configurePocketnetNodes(POOL);
    setPocketnetRpcRouter(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("puts a gateway that has just failed last", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    respond(200, { data: 1 });
    await rpcFetchWithFailover("/rpc/getnodeinfo", {}, { nodes: POOL });
    expect(gatewayCandidates()).toEqual([POOL[1], POOL[2], POOL[0]]);
  });

  it("follows the proxy settings", () => {
    setPocketnetRpcRouter({ shouldUseLocal: () => false, allowLocalFallback: () => false, gatewayBaseUrls: () => [POOL[2]] });
    expect(gatewayCandidates()).toEqual([POOL[2]]);
    setPocketnetRpcRouter(null);
  });
});
