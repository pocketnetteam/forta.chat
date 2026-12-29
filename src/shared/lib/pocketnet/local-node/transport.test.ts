import { CapacitorHttp } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_NODE_CONSTANTS as C } from "./constants";
import { localNodeRequest } from "./transport";

vi.mock("@capacitor/core", () => ({
  CapacitorHttp: { request: vi.fn() },
}));

const req = { url: "http://1.2.3.4:38081/public/", timeout: 500 };
const web = { isNative: false, hostname: "localhost" };

describe("local HTTP deadlines", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([true, false])("bounds a stalled HTTP 200 body (AbortController %s)", async (supported) => {
    if (!supported) vi.stubGlobal("AbortController", undefined);
    let signal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return { ok: true, json: () => new Promise(() => undefined) } as Response;
    });
    const check = expect(localNodeRequest(req, { ...web, fetchImpl })).rejects.toMatchObject({ code: 408 });
    await vi.advanceTimersByTimeAsync(500);
    await check;
    if (supported) expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the unread body on HTTP errors immediately", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue({ ok: false, status: 503 } as Response);
    await expect(localNodeRequest(req, { ...web, fetchImpl })).rejects.toMatchObject({ code: 503 });
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up on synchronous failure and cancellation even if fetch ignores the signal", async () => {
    const fetchImpl = vi.fn(() => { throw new Error("offline"); });
    await expect(localNodeRequest(req, { ...web, fetchImpl })).rejects.toMatchObject({ code: 0 });
    expect(vi.getTimerCount()).toBe(0);
    const controller = new AbortController();
    const pending = localNodeRequest({ ...req, signal: controller.signal }, {
      ...web, fetchImpl: () => new Promise(() => undefined),
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: -1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds native probes across cancellations until the native bridge actually settles", async () => {
    const native = vi.mocked(CapacitorHttp.request);
    let finish!: () => void;
    native.mockReturnValue(new Promise((resolve) => {
      finish = () => resolve({ status: 200, data: {}, headers: {}, url: req.url });
    }));
    const probe = (signal?: AbortSignal) =>
      localNodeRequest({ ...req, signal, probe: true }, { isNative: true });
    const check = expect(probe()).rejects.toMatchObject({ code: 408 });
    await vi.advanceTimersByTimeAsync(500);
    await check;
    for (let i = 1; i < C.INI_NODE_COUNT; i++) {
      const controller = new AbortController();
      const p = probe(controller.signal);
      controller.abort();
      await expect(p).rejects.toMatchObject({ code: -1 });
    }
    await expect(probe()).rejects.toMatchObject({ message: "probesbusy" });
    expect(native).toHaveBeenCalledTimes(C.INI_NODE_COUNT);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await expect(probe()).resolves.toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });
});
