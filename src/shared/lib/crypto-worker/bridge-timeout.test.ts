import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression: bridge `send()` used to settle ONLY on a worker response, an
 * `onerror`, or an explicit terminate. A worker that dies silently (Android
 * WebView: the OS reaps the worker process, or a module-worker script never
 * loads without firing onerror) swallowed every later postMessage forever —
 * and the text-send path in SyncEngine had no timeout of its own, so the
 * message sat on "sending" for eternity and the room's FIFO blocked every
 * later message. Each request must now reject with the infra prefix after
 * its liveness cap so callers' `isWorkerInfraError` main-thread fallbacks
 * fire instead of hanging.
 */

type Posted = { msg: Record<string, unknown>; transfer: Transferable[] };

class FakeWorker {
  static instances: FakeWorker[] = [];
  posted: Posted[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; filename?: string; lineno?: number }) => void) | null = null;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(msg: Record<string, unknown>, transfer: Transferable[] = []) {
    this.posted.push({ msg, transfer });
  }

  reply(id: number, payload: { result?: unknown; error?: string }) {
    this.onmessage?.({ data: { id, ...payload } });
  }

  terminate() {
    this.terminated = true;
  }
}

async function loadBridge() {
  vi.resetModules();
  return import("./bridge");
}

const encryptParams = {
  users: [{ id: "u1", keys: ["aa"] }],
  myId: "u1",
  privateKeys: ["bb"],
  targetUserId: "u2",
  text: "hi",
  time: 0,
  block: 10,
};

beforeEach(() => {
  FakeWorker.instances = [];
  vi.stubGlobal("Worker", FakeWorker as unknown as typeof Worker);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bridge — request liveness timeout", () => {
  it("rejects a never-answered encrypt request with an infra error after the request cap", async () => {
    const { workerEncrypt, isWorkerInfraError, WORKER_REQUEST_TIMEOUT_MS } = await loadBridge();
    const p = workerEncrypt(encryptParams);

    let err: unknown;
    void p.catch((e) => { err = e; });
    await vi.advanceTimersByTimeAsync(WORKER_REQUEST_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Worker error: encrypt request timed out/);
    // The infra prefix is what makes the callers' main-thread fallback fire.
    expect(isWorkerInfraError(err)).toBe(true);
  });

  it("discards a never-responded worker and downgrades support after a timeout", async () => {
    const { workerEncrypt, isCryptoWorkerSupported, WORKER_REQUEST_TIMEOUT_MS } = await loadBridge();
    const p = workerEncrypt(encryptParams);
    // Attach the rejection handler BEFORE advancing timers: the bridge
    // rejects inside the fake-timer tick, and a handler-less rejection
    // would trip Node's unhandledRejection (vitest attributes it to the
    // test and fails it).
    const rejection = expect(p).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(WORKER_REQUEST_TIMEOUT_MS);
    await rejection;

    // A worker that never answered is a load failure on this WebView
    // (WEE-92 H1): drop it so later calls go straight to the main thread
    // instead of each burning a full timeout.
    expect(FakeWorker.instances[0].terminated).toBe(true);
    expect(isCryptoWorkerSupported()).toBe(false);
  });

  it("keeps a previously responsive worker alive when one request times out", async () => {
    const { workerEncrypt, isCryptoWorkerSupported, WORKER_REQUEST_TIMEOUT_MS } = await loadBridge();

    // First request: the worker answers → workerEverResponded = true.
    const p1 = workerEncrypt(encryptParams);
    const w = FakeWorker.instances[0];
    w.reply(w.posted[0].msg.id as number, { result: { encrypted: "e1", nonce: "n1" } });
    await expect(p1).resolves.toEqual({ encrypted: "e1", nonce: "n1" });

    // Second request: no answer → times out, but the worker is NOT dropped —
    // it may merely be busy with a long file operation. Handler attached
    // before advancing timers (see the test above).
    const p2 = workerEncrypt(encryptParams);
    const rejection2 = expect(p2).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(WORKER_REQUEST_TIMEOUT_MS);
    await rejection2;
    expect(w.terminated).toBe(false);
    expect(isCryptoWorkerSupported()).toBe(true);

    // Third request reuses the same worker and still resolves.
    const p3 = workerEncrypt(encryptParams);
    w.reply(w.posted[2].msg.id as number, { result: { encrypted: "e3", nonce: "n3" } });
    await expect(p3).resolves.toEqual({ encrypted: "e3", nonce: "n3" });
  });

  it("gives file decrypt the longer liveness cap", async () => {
    const { workerDecryptFile, WORKER_REQUEST_TIMEOUT_MS, WORKER_FILE_TIMEOUT_MS } = await loadBridge();
    const p = workerDecryptFile(new ArrayBuffer(4), "s");

    let settled = false;
    void p.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    await vi.advanceTimersByTimeAsync(WORKER_REQUEST_TIMEOUT_MS);
    expect(settled).toBe(false); // still pending at the text-request cap

    await vi.advanceTimersByTimeAsync(WORKER_FILE_TIMEOUT_MS - WORKER_REQUEST_TIMEOUT_MS);
    await expect(p).rejects.toThrow(/decryptFile request timed out/);
  });

  it("ignores a late worker response after the request already timed out", async () => {
    const { workerEncrypt, WORKER_REQUEST_TIMEOUT_MS } = await loadBridge();
    const p = workerEncrypt(encryptParams);
    // Handler attached before advancing timers (see the test above).
    const rejection = expect(p).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(WORKER_REQUEST_TIMEOUT_MS);
    await rejection;

    // The worker answers after the fact — must not resolve the dead promise
    // or throw.
    const w = FakeWorker.instances[0];
    expect(() =>
      w.reply(w.posted[0].msg.id as number, { result: { encrypted: "late", nonce: "n" } }),
    ).not.toThrow();
  });
});

describe("bridge — a long queue is not a dead worker", () => {
  const { text: _text, ...common } = encryptParams;
  const decryptParams = { ...common, room: "!a:s", encData: { encrypted: "e", nonce: "n" } };

  /** Sends `count` decrypt requests; `state[i]` tells how each one ended. */
  async function queueDecrypts(count: number) {
    const bridge = await loadBridge();
    const state: string[] = [];
    for (let i = 0; i < count; i++) {
      state.push("waiting");
      void bridge.workerDecrypt(decryptParams).then(
        (v) => { state[i] = v; },
        (e: Error) => { state[i] = bridge.isWorkerInfraError(e) ? "main thread" : "error"; },
      );
    }
    const worker = FakeWorker.instances[0];
    const answer = (i: number) => worker.reply(worker.posted[i].msg.id as number, { result: "m" + i });
    return { bridge, state, worker, answer };
  }

  it("lets a decrypt request wait as long as the worker goes on answering", async () => {
    const { bridge, state, answer } = await queueDecrypts(3);
    await vi.advanceTimersByTimeAsync(15_000);
    answer(0);
    await vi.advanceTimersByTimeAsync(15_000);
    answer(1);
    await vi.advanceTimersByTimeAsync(bridge.WORKER_REQUEST_TIMEOUT_MS - 1);
    expect(state).toEqual(["m0", "m1", "waiting"]);
    // Silent for the whole cap now: the worker is dead.
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toEqual(["m0", "m1", "main thread"]);
  });

  it("does not take the answers to files for a sign of life of the text queue", async () => {
    const { bridge, state, worker, answer } = await queueDecrypts(2);
    answer(0);
    const file = bridge.workerDecryptFile(new ArrayBuffer(4), "s");
    await vi.advanceTimersByTimeAsync(15_000);
    worker.reply(worker.posted[2].msg.id as number, { result: new ArrayBuffer(1) });
    await file;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state).toEqual(["m0", "main thread"]);
  });

  it("gives a message being sent no more than its cap", async () => {
    const { bridge, answer } = await queueDecrypts(1);
    const sent = expect(bridge.workerEncrypt(encryptParams)).rejects.toThrow(/encrypt request timed out/);
    await vi.advanceTimersByTimeAsync(15_000);
    answer(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await sent;
  });

  it("reads the answers that arrived while the main thread was frozen", async () => {
    const { bridge, state, answer } = await queueDecrypts(1);
    // The clock moves on, but no timer and no message is handled.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(bridge.WORKER_REQUEST_TIMEOUT_MS);
    expect(state).toEqual(["waiting"]);
    answer(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual(["m0"]);
  });

  it("still gives up on a dead worker after a freeze", async () => {
    const { bridge, state } = await queueDecrypts(1);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(bridge.WORKER_REQUEST_TIMEOUT_MS + 1_000);
    expect(state).toEqual(["main thread"]);
  });
});

describe("bridge — the chat on screen", () => {
  it("tells the worker, also one that is created later", async () => {
    const bridge = await loadBridge();
    bridge.focusCryptoRoom("!a:s");
    expect(FakeWorker.instances).toHaveLength(0);
    bridge.isCryptoWorkerSupported();
    const [first] = FakeWorker.instances;
    bridge.focusCryptoRoom("!a:s");
    bridge.focusCryptoRoom("!b:s");
    bridge.focusCryptoRoom(null);
    expect(first.posted.map((p) => p.msg)).toEqual([
      { type: "focus", room: "!a:s" },
      { type: "focus", room: "!b:s" },
      { type: "focus", room: null },
    ]);
    bridge.focusCryptoRoom("!c:s");
    first.onerror?.({ message: "gone" });
    bridge.isCryptoWorkerSupported();
    void bridge.workerEncrypt(encryptParams).catch(() => undefined);
    expect(FakeWorker.instances[1].posted[0].msg).toEqual({ type: "focus", room: "!c:s" });
  });
});

describe("bridge — worker lifetime isolation", () => {
  it("releases every caller of a discarded worker for immediate fallback", async () => {
    const bridge = await loadBridge();
    const fileError = vi.fn();
    void bridge.workerDecryptFile(new ArrayBuffer(4), "s").catch(fileError);
    const expired = bridge.workerEncrypt(encryptParams).catch((error) => error);
    await vi.advanceTimersByTimeAsync(bridge.WORKER_REQUEST_TIMEOUT_MS);
    expect(bridge.isWorkerInfraError(await expired)).toBe(true);
    expect(fileError).toHaveBeenCalledOnce();
    expect(bridge.isWorkerInfraError(fileError.mock.calls[0][0])).toBe(true);
    bridge.terminateCryptoWorker();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a previous lifetime's timeout or error kill a replacement", async () => {
    const bridge = await loadBridge();
    void bridge.workerEncrypt(encryptParams).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    void bridge.workerEncrypt(encryptParams).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(bridge.WORKER_REQUEST_TIMEOUT_MS - 500);
    const result = bridge.workerEncrypt(encryptParams).catch(() => null);
    const [old, current] = FakeWorker.instances;
    await vi.advanceTimersByTimeAsync(500);
    expect(current.terminated).toBe(false);
    old.onerror?.({ message: "late event" });
    expect(current.terminated).toBe(false);
    current.reply(current.posted[0].msg.id as number, { result: { encrypted: "ok", nonce: "n" } });
    await expect(result).resolves.toEqual({ encrypted: "ok", nonce: "n" });
  });

  it("cleans up the request timer if posting throws synchronously", async () => {
    const bridge = await loadBridge();
    bridge.isCryptoWorkerSupported();
    const [worker] = FakeWorker.instances;
    vi.spyOn(worker, "postMessage").mockImplementationOnce(() => { throw new Error("post failed"); });
    await expect(bridge.workerEncrypt(encryptParams)).rejects.toThrow("post failed");
    expect(vi.getTimerCount()).toBe(0);
  });
});
