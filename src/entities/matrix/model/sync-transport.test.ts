import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sdk from "matrix-js-sdk-bastyon/lib/browser-index.js";
import { isNetworkSwitch, type ConnectivityChange } from "@/shared/lib/connectivity";
import {
  attachSyncTransport, BIG_BODY_STALL_AFTER_SWITCH_MS, BIG_BODY_STALL_MS, BODY_STALL_AFTER_SWITCH_MS, BODY_STALL_MS,
  FIRST_SYNC_HEADERS_MS, LONG_POLL_GRACE_MS, SWITCH_RETRY_DELAYS_MS, SyncTransport, type FirstSyncProgress,
} from "./sync-transport";

const HS = "https://hs.test";
const FIRST = `${HS}/_matrix/client/r0/sync?filter=1&timeout=0`;
const POLL = `${HS}/_matrix/client/r0/sync?filter=1&timeout=60000&since=s1`;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** A request that never answers; rejects on abort unless `deaf`. */
const hang = (init?: RequestInit, deaf = false) => new Promise<Response>((_, reject) => {
  if (!deaf) init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
});

/** A response whose body the test feeds by hand. */
function openBody() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } }), { status: 200 });
  return {
    response,
    push: (text: string) => ctrl.enqueue(new TextEncoder().encode(text)),
    fail: (error: Error) => ctrl.error(error),
    close: () => ctrl.close(),
  };
}

describe("SyncTransport", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("passes other requests through untouched", async () => {
    const init = { method: "GET" };
    const base = vi.fn(async () => json({}));
    await new SyncTransport(undefined, base).fetch(`${HS}/_matrix/client/versions`, init);
    expect(base).toHaveBeenCalledWith(`${HS}/_matrix/client/versions`, init);
  });

  it("repeats a waiting /sync on the new connection after a network switch, even if abort is ignored", async () => {
    const base = vi.fn<typeof fetch>()
      .mockImplementationOnce((_, init) => hang(init, true))
      .mockImplementationOnce(async () => json({ next_batch: "s2" }));
    const transport = new SyncTransport(undefined, base);
    const result = transport.fetch(POLL, {});
    await vi.advanceTimersByTimeAsync(5_000);
    transport.networkSwitched();
    expect(await (await result).json()).toEqual({ next_batch: "s2" });
    // The repeat asks for what is there now, so "Connecting…" does not stay until the next message.
    expect(base.mock.calls.map(([url]) => url)).toEqual([POLL, POLL.replace("timeout=60000", "timeout=0")]);
  });

  it("tries again when the new network is not ready at once, then gives the error to the SDK", async () => {
    const base = vi.fn<typeof fetch>()
      .mockImplementationOnce((_, init) => hang(init))
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const transport = new SyncTransport(undefined, base);
    const result = transport.fetch(POLL, {}).catch((e: Error) => e);
    transport.networkSwitched();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBeInstanceOf(TypeError);
    expect(base).toHaveBeenCalledTimes(2 + SWITCH_RETRY_DELAYS_MS.length);
  });

  it("does not repeat a failure without a network switch", async () => {
    const base = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(new SyncTransport(undefined, base).fetch(POLL, {})).rejects.toThrow("Failed to fetch");
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("gives the first /sync five minutes and a long-poll its poll time plus a margin", async () => {
    for (const [url, limit] of [[FIRST, FIRST_SYNC_HEADERS_MS], [POLL, 60_000 + LONG_POLL_GRACE_MS]] as const) {
      const settled = vi.fn();
      new SyncTransport(undefined, (_, init) => hang(init)).fetch(url, {}).catch(settled);
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledTimes(1);
      expect((settled.mock.calls[0][0] as Error).name).toBe("Error");
    }
  });

  it("ends a download that stopped halfway", async () => {
    const body = openBody();
    const result = new SyncTransport(undefined, async () => body.response).fetch(FIRST, {}).catch((e: Error) => e);
    body.push("{");
    await vi.advanceTimersByTimeAsync(BODY_STALL_MS + 1);
    expect((await result as Error).message).toContain("stalled");
  });

  it("keeps a download that survives the switch", async () => {
    const body = openBody();
    const base = vi.fn(async () => body.response);
    const transport = new SyncTransport(undefined, base);
    const result = transport.fetch(FIRST, {});
    body.push('{"next_batch":');
    await vi.advanceTimersByTimeAsync(1);
    transport.networkSwitched();
    await vi.advanceTimersByTimeAsync(BODY_STALL_AFTER_SWITCH_MS - 1);
    body.push('"s1"}');
    body.close();
    expect(await (await result).json()).toEqual({ next_batch: "s1" });
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("gives a first answer that is well under way more time, also after a switch", async () => {
    const body = openBody();
    const base = vi.fn<typeof fetch>().mockResolvedValueOnce(body.response).mockResolvedValueOnce(json({}));
    const transport = new SyncTransport(undefined, base);
    void transport.fetch(FIRST, {});
    for (const pause of [BIG_BODY_STALL_MS, BIG_BODY_STALL_AFTER_SWITCH_MS]) {
      body.push(" ".repeat(300_000));
      await vi.advanceTimersByTimeAsync(pause - 1);
      body.push(" ");
      await vi.advanceTimersByTimeAsync(1);
      transport.networkSwitched();
    }
    expect(base).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BIG_BODY_STALL_AFTER_SWITCH_MS);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("an answer that comes after its request was given up changes nothing", async () => {
    const seen: FirstSyncProgress[] = [];
    let late!: (response: Response) => void;
    const base = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((r) => { late = r; })) // a WebView that ignores the abort
      .mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
    const transport = new SyncTransport((p) => seen.push(p), base);
    const result = transport.fetch(FIRST, {}).catch((e: Error) => e);
    transport.networkSwitched();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBeInstanceOf(TypeError);
    late(openBody().response);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.map((p) => p.phase)).not.toContain("downloading");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repeats a download the switch killed", async () => {
    const dead = openBody();
    const base = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(dead.response)
      .mockResolvedValueOnce(json({ next_batch: "s1" }));
    const transport = new SyncTransport(undefined, base);
    const result = transport.fetch(FIRST, {});
    await vi.advanceTimersByTimeAsync(1);
    transport.networkSwitched();
    await vi.advanceTimersByTimeAsync(BODY_STALL_AFTER_SWITCH_MS);
    expect(await (await result).json()).toEqual({ next_batch: "s1" });
  });

  it("repeats it as well when the old connection ends with an error, or delivers a last piece first", async () => {
    for (const last of ["error", "piece"]) {
      const dead = openBody();
      const base = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(dead.response)
        .mockResolvedValueOnce(json({ next_batch: "s1" }));
      const transport = new SyncTransport(undefined, base);
      const result = transport.fetch(FIRST, {});
      dead.push('{"next_');
      await vi.advanceTimersByTimeAsync(1);
      transport.networkSwitched();
      if (last === "error") dead.fail(new TypeError("network error")); // ERR_NETWORK_CHANGED
      else dead.push("batch");
      await vi.advanceTimersByTimeAsync(BODY_STALL_AFTER_SWITCH_MS + 1);
      expect(base).toHaveBeenCalledTimes(2);
      expect(await (await result).json()).toEqual({ next_batch: "s1" });
    }
  });

  it("stops when the SDK stops, also between two tries", async () => {
    const stop = new AbortController();
    const base = vi.fn<typeof fetch>()
      .mockImplementationOnce((_, init) => hang(init))
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const transport = new SyncTransport(undefined, base);
    const result = transport.fetch(POLL, { signal: stop.signal }).catch((e: Error) => e);
    transport.networkSwitched();
    await vi.advanceTimersByTimeAsync(10);
    stop.abort();
    expect((await result as Error).name).toBe("AbortError");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("reports the steps of the first /sync only", async () => {
    const seen: FirstSyncProgress[] = [];
    const transport = new SyncTransport((p) => seen.push(p), async () => json({ next_batch: "s1" }));
    await transport.fetch(POLL, {});
    expect(seen).toEqual([]);
    await transport.fetch(FIRST, {});
    expect(seen.map((p) => p.phase)).toEqual(["waiting", "downloading", "preparing"]);
    expect(seen[2].bytes).toBe(JSON.stringify({ next_batch: "s1" }).length);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("with the real SDK client", () => {
  it("a network switch does not look like a disconnect, and the first /sync uses the filter id", async () => {
    const syncUrls: URL[] = [];
    const answers: ((r: Response) => void)[] = [];
    const base: typeof fetch = async (resource, init) => {
      const url = new URL(String(resource));
      if (url.pathname.endsWith("/sync")) {
        syncUrls.push(url);
        if (syncUrls.length === 1) return json({ next_batch: "s1" });
        return Promise.race([hang(init), new Promise<Response>((resolve) => answers.push(resolve))]);
      }
      if (url.pathname.endsWith("/filter")) return json({ filter_id: "f1" });
      if (url.pathname.endsWith("/versions")) return json({ versions: ["v1.1", "r0.6.1"] });
      if (url.pathname.includes("/pushrules")) return json({ global: {} });
      return json({});
    };
    const transport = new SyncTransport(undefined, base);
    const client = sdk.createClient({
      baseUrl: HS, userId: "@me:hs.test", accessToken: "t", deviceId: "D", fetchFn: transport.fetch,
    });
    const states: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client.on("sync" as any, (state: string) => { states.push(state); });
    attachSyncTransport(client.http, () => "f1");
    try {
      await client.startClient({ pollTimeout: 60_000, initialSyncLimit: 4 });
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      expect(syncUrls[0].searchParams.get("filter")).toBe("f1");
      expect(syncUrls[0].searchParams.has("since")).toBe(false);

      transport.networkSwitched();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      expect(syncUrls[2].searchParams.get("since")).toBe("s1");
      answers[1](json({ next_batch: "s2" }));
      await vi.waitFor(() => expect(client.store.getSyncToken()).toBe("s2"));
      expect(states).not.toContain("RECONNECTING");
      expect(states).not.toContain("ERROR");
    } finally {
      client.stopClient();
    }
  });
});

describe("isNetworkSwitch", () => {
  const change = (previousType: ConnectivityChange["type"], type: ConnectivityChange["type"]): ConnectivityChange => ({
    previousConnected: previousType !== "none", previousType, connected: type !== "none", type,
  });
  it.each([
    ["wifi", "cellular", true], ["cellular", "wifi", true], ["none", "wifi", true],
    ["wifi", "none", false], ["unknown", "wifi", false], ["wifi", "unknown", false],
  ] as const)("%s → %s: %s", (from, to, expected) => {
    expect(isNetworkSwitch(change(from, to))).toBe(expected);
  });
});
