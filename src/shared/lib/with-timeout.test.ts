import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { withDeadline, withTimeout } from "./with-timeout";

describe("withTimeout", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("resolves when promise settles before timeout", async () => {
    const p = withTimeout(Promise.resolve(42), 1000, "test");
    await expect(p).resolves.toBe(42);
  });

  it("rejects when promise rejects before timeout", async () => {
    const p = withTimeout(Promise.reject(new Error("fail")), 1000, "test");
    await expect(p).rejects.toThrow("fail");
  });

  it("rejects with timeout error when promise does not settle in time", async () => {
    const neverResolve = new Promise(() => {});
    const p = withTimeout(neverResolve, 500, "slow-op");

    vi.advanceTimersByTime(500);

    await expect(p).rejects.toThrow("slow-op timed out after 500ms");
  });

  it("clears timer when promise resolves before timeout", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const p = withTimeout(Promise.resolve("ok"), 5000, "test");
    await p;
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});

describe("withDeadline", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Work that never ends by itself, and the signal it was given. */
  const endless = () => {
    let given: AbortSignal | undefined;
    const work = (signal: AbortSignal) => { given = signal; return new Promise<string>(() => {}); };
    return { work, signal: () => given };
  };

  it("passes the result or the error of the work through", async () => {
    await expect(withDeadline(async () => 42, 1000, "test")).resolves.toBe(42);
    await expect(withDeadline(async () => { throw new Error("fail"); }, 1000, "test")).rejects.toThrow("fail");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the work at the deadline", async () => {
    const { work, signal } = endless();
    const p = withDeadline(work, 500, "slow-op");
    const settled = expect(p).rejects.toThrow("slow-op timed out after 500ms");
    await vi.advanceTimersByTimeAsync(499);
    expect(signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(signal()?.aborted).toBe(true);
  });

  it("stops the work when the caller cancels", async () => {
    const outer = new AbortController();
    const { work, signal } = endless();
    const p = withDeadline(work, 500, "slow-op", outer.signal);
    outer.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(signal()?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not begin work that is cancelled already", async () => {
    const outer = new AbortController();
    outer.abort();
    const work = vi.fn(async () => 1);
    await expect(withDeadline(work, 500, "slow-op", outer.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(work).not.toHaveBeenCalled();
  });
});
