import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SEND_EVENT_NETWORK_TIMEOUT_MS,
  createSendTimeoutFetch,
  isEventSendRequest,
  queueMessagesPerRoom,
  retryRateLimitOnly,
} from "./send-transport";

const SEND_URL = "https://matrix.example/_matrix/client/v3/rooms/!r%3Aexample/send/m.room.message/cli_1";

/** A fetch that never answers until its signal aborts — a dead socket. */
function hangingFetch() {
  return vi.fn((_resource: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError")),
      );
    }),
  );
}

describe("isEventSendRequest", () => {
  it("matches the event-send PUT only", () => {
    expect(isEventSendRequest(new URL(SEND_URL), { method: "PUT" })).toBe(true);
    expect(isEventSendRequest(SEND_URL, { method: "put" })).toBe(true);
    expect(isEventSendRequest(SEND_URL, { method: "GET" })).toBe(false);
    expect(
      isEventSendRequest("https://matrix.example/_matrix/client/v3/rooms/!r/redact/%24ev/m1", { method: "PUT" }),
    ).toBe(true);
    expect(isEventSendRequest("https://matrix.example/_matrix/client/v3/sync?timeout=30000", {})).toBe(false);
    expect(
      isEventSendRequest("https://matrix.example/_matrix/client/v3/rooms/!r/state/m.room.name/", { method: "PUT" }),
    ).toBe(false);
  });

  it("keeps the chat timeout on unknown types and redactions, and leaves call signalling to the SDK", () => {
    const route = (type: string) => SEND_URL.replace("m.room.message", type);
    const lookup = vi.fn(() => "m.call.negotiate");
    for (const type of ["m.call.invite", "m.call.answer", "m.call.candidates", "m.call.select_answer",
      "m.call.negotiate", "m.call.hangup", "m.call.reject", "m.call.replaces",
      "m.call.sdp_stream_metadata_changed", "org.matrix.call.sdp_stream_metadata_changed",
      "m.call.asserted_identity", "org.matrix.call.asserted_identity"]) {
      expect(isEventSendRequest(route(type), { method: "PUT" }, lookup)).toBe(false);
    }
    expect(isEventSendRequest(route("m.call.custom_payload"), { method: "PUT" }, lookup)).toBe(true);
    expect(isEventSendRequest(route("org.matrix.metadata"), { method: "PUT" }, lookup)).toBe(true);
    expect(isEventSendRequest(route("m.room.encrypted"), { method: "PUT" })).toBe(true);
    expect(isEventSendRequest(route("m.room.encrypted").replace("cli_1", "%"), { method: "PUT" }, lookup)).toBe(true);
    const device = "https://matrix.example/_matrix/client/v3/sendToDevice/m.call.negotiate/cli_1";
    expect(isEventSendRequest(device, { method: "PUT" }, lookup)).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("createSendTimeoutFetch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a hanging event send after the deadline and aborts the request", async () => {
    vi.useFakeTimers();
    const base = hangingFetch();
    const timedFetch = createSendTimeoutFetch(base, 1_000);

    const result = timedFetch(new URL(SEND_URL), { method: "PUT", body: "{}" });
    const assertion = expect(result).rejects.toThrow("Send event timed out after 1000ms");
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;

    const signal = base.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(true);
  });

  it("aborts a stalled group state response body after headers", async () => {
    vi.useFakeTimers();
    const url = SEND_URL.replace("/send/m.room.message/cli_1", "/state/m.room.encryption/pcrypto.sender.group");
    const base = vi.fn(async (_resource: RequestInfo | URL, init?: RequestInit) =>
      new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      })),
    );
    const request = createSendTimeoutFetch(base, 1000)(url, { method: "PUT" });
    const check = expect(request).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(base.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it.each(["no headers", "partial 200", "partial 502"])(
    "releases the SDK even when the transport ignores abort (%s)", async phase => {
      vi.useFakeTimers();
      const base = vi.fn(async (_resource: RequestInfo | URL, _init?: RequestInit) => {
        if (phase === "no headers") return new Promise<Response>(() => {});
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
        }), { status: phase === "partial 200" ? 200 : 502 });
      });
      const result = createSendTimeoutFetch(base, 1000)(SEND_URL, { method: "PUT" });
      const outcome = vi.fn();
      void result.then(() => outcome("premature success"), error => outcome(error.message));
      await vi.advanceTimersByTimeAsync(1000);
      expect(outcome).toHaveBeenCalledWith("Send event timed out after 1000ms");
      expect(base.mock.calls[0][1]?.signal?.aborted).toBe(true);
    },
  );

  it("does not time out an answered send", async () => {
    vi.useFakeTimers();
    const response = new Response("{}", { status: 200 });
    const timedFetch = createSendTimeoutFetch(vi.fn(async () => response), 1_000);

    await expect(timedFetch(SEND_URL, { method: "PUT" })).resolves.toBe(response);
    expect(await response.json()).toEqual({});
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("passes other requests through untouched, without a deadline", async () => {
    const base = vi.fn(async () => new Response("{}"));
    const timedFetch = createSendTimeoutFetch(base, 1);
    const init = { method: "GET" };

    await timedFetch("https://matrix.example/_matrix/client/v3/sync", init);

    expect(base).toHaveBeenCalledWith("https://matrix.example/_matrix/client/v3/sync", init);
  });

  it("keeps an abort from the SDK an AbortError", async () => {
    const base = hangingFetch();
    const timedFetch = createSendTimeoutFetch(base, 60_000);
    const sdkAbort = new AbortController();

    const result = timedFetch(SEND_URL, { method: "PUT", signal: sdkAbort.signal });
    sdkAbort.abort();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("uses a deadline shorter than SyncEngine's 20 s send-event timeout", () => {
    expect(SEND_EVENT_NETWORK_TIMEOUT_MS).toBeLessThan(20_000);
  });
});

describe("queueMessagesPerRoom", () => {
  const event = (type: string, roomId: string, association = false) => ({
    getType: () => type,
    getRoomId: () => roomId,
    hasAssociation: () => association,
  });

  it("gives each room its own message queue", () => {
    expect(queueMessagesPerRoom(event("m.room.message", "!a"))).toBe("message:!a");
    expect(queueMessagesPerRoom(event("m.room.message", "!b"))).toBe("message:!b");
    expect(queueMessagesPerRoom(event("m.reaction", "!a", true))).toBe("message:!a");
  });

  it("does not queue other events", () => {
    expect(queueMessagesPerRoom(event("m.call.invite", "!a"))).toBeNull();
  });
});

describe("retryRateLimitOnly", () => {
  it("waits out a rate limit and gives up on anything else", () => {
    const rateLimit = vi.fn(() => 3_000);
    const retry = retryRateLimitOnly(rateLimit);

    expect(retry(null, 1, { name: "M_LIMIT_EXCEEDED" })).toBe(3_000);
    expect(retry(null, 1, { name: "ConnectionError" })).toBe(-1);
    expect(retry(null, 1, { name: "M_UNKNOWN" })).toBe(-1);
    expect(rateLimit).toHaveBeenCalledTimes(1);
  });
});
