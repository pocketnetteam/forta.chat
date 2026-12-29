/**
 * Transport settings for outbound Matrix events (PUT /rooms/{id}/send/...).
 *
 * The SDK sends through `fetch` with no deadline unless `localTimeoutMs` is
 * set, and its default scheduler puts every m.room.message of every room in
 * one queue. A PUT left hanging by a dead socket (WiFi ↔ cellular handover)
 * therefore blocked all later messages of all rooms until the socket died,
 * and SyncEngine's own timeout only stopped waiting — the request stayed at
 * the head of that queue. These helpers bound the send request and keep one
 * room's stuck send from holding up the others.
 */
/** The part of MatrixEvent the scheduler hooks read. Structural, because the
 *  SDK's lib/ and src/ declarations of MatrixEvent do not unify. */
export interface SchedulableEvent {
  getType(): string;
  hasAssociation(): boolean;
  getRoomId(): string | undefined;
}

/** Deadline for one event-send request including the acknowledgement. Shorter than
 *  SyncEngine's SEND_EVENT_TIMEOUT_MS (20 s), so the SDK has already
 *  marked the event NOT_SENT when SyncEngine retries it. */
export const SEND_EVENT_NETWORK_TIMEOUT_MS = 15_000;

/** Event sends and redactions: both are small PUTs whose hang blocks the
 *  room's outbound queue in SyncEngine. */
const SEND_EVENT_PATH = /\/_matrix\/client\/[^/]+\/rooms\/([^/]+)\/(send|redact)\/([^/]+)\/([^/]+)\/?$/;
const GROUP_KEY_PATH = /\/_matrix\/client\/[^/]+\/rooms\/[^/]+\/state\/m\.room\.encryption\/pcrypto\.[^/]+$/;
const ROOM_CALL_EVENTS = new Set([
  "m.call.invite", "m.call.answer", "m.call.candidates", "m.call.select_answer",
  "m.call.negotiate", "m.call.reject", "m.call.hangup", "m.call.replaces",
  "m.call.sdp_stream_metadata_changed", "org.matrix.call.sdp_stream_metadata_changed",
  "m.call.asserted_identity", "org.matrix.call.asserted_identity",
]);
type PendingEventType = (roomId: string, txnId: string) => string | undefined;

/** Error name for a retry that found the SDK still sending the same txnId.
 *  SyncEngine matches on the name (not instanceof) and re-polls without
 *  counting a retry: the earlier attempt is bounded by the send deadline or
 *  a server rate limit, and may still succeed. */
export const SEND_IN_FLIGHT_ERROR = "SendInFlightError";

/** Minimum age before reclaiming a local echo missing from its scheduler
 *  queue. Age alone cannot distinguish a lost attempt from a rate-limit
 *  backoff or active encryption. */
export const STALE_LOCAL_ECHO_MS = 60_000;

export function sendInFlightError(txnId: string, status: string | null): Error {
  const err = new Error(`[matrix] send ${txnId} not retried: earlier attempt is ${status ?? "unknown"}`);
  err.name = SEND_IN_FLIGHT_ERROR;
  return err;
}

type FetchFn = typeof globalThis.fetch;

function requestUrl(resource: RequestInfo | URL): string {
  if (typeof resource === "string") return resource;
  if (resource instanceof URL) return resource.href;
  return resource.url;
}

function requestMethod(resource: RequestInfo | URL, init?: RequestInit): string {
  const method = init?.method
    ?? (typeof resource === "object" && !(resource instanceof URL) ? resource.method : undefined)
    ?? "GET";
  return method.toUpperCase();
}

/** Apply the chat deadline only to room writes outside the call signalling protocol. */
export function isEventSendRequest(
  resource: RequestInfo | URL, init?: RequestInit, pendingEventType?: PendingEventType,
): boolean {
  if (requestMethod(resource, init) !== "PUT") return false;
  const path = requestUrl(resource).split(/[?#]/, 1)[0];
  const route = SEND_EVENT_PATH.exec(path);
  if (!route) return false;
  const [, room, action, wireType, txn] = route;
  if (action === "redact") return true;
  try {
    const type = decodeURIComponent(wireType);
    // The local echo retains its clear type even when the SDK sends m.room.encrypted.
    const clearType = type === "m.room.encrypted"
      ? pendingEventType?.(decodeURIComponent(room), decodeURIComponent(txn))
      : type;
    return !clearType || !ROOM_CALL_EVENTS.has(clearType);
  } catch {
    // A malformed path cannot identify a known call event.
    return true;
  }
}

/**
 * A `fetchFn` for the SDK that gives event-send requests a deadline and leaves
 * every other request (the /sync long-poll included) as it was. On timeout the
 * request is aborted, so the socket is released, and the call rejects with a
 * plain Error: the SDK turns it into a ConnectionError and marks the event
 * NOT_SENT. An abort the SDK asked for itself still rejects as an AbortError.
 */
export function createSendTimeoutFetch(
  baseFetch: FetchFn = (...args) => globalThis.fetch(...args),
  timeoutMs: number = SEND_EVENT_NETWORK_TIMEOUT_MS,
  pendingEventType?: PendingEventType,
): FetchFn {
  return async (resource, init) => {
    const isGroupKey = requestMethod(resource, init) === "PUT"
      && GROUP_KEY_PATH.test(requestUrl(resource).split(/[?#]/, 1)[0]);
    if (!isGroupKey && !isEventSendRequest(resource, init, pendingEventType)) return baseFetch(resource, init);

    const controller = new AbortController();
    const outer = init?.signal ?? (typeof Request !== "undefined" && resource instanceof Request ? resource.signal : null);
    if (outer?.aborted) throw new DOMException("Aborted", "AbortError");
    // A native bridge can ignore abort, or deliver headers and never finish
    // the body. Either way the SDK scheduler must release its room.
    let rejectGuard!: (error: Error) => void;
    const guard = new Promise<never>((_, reject) => { rejectGuard = reject; });
    const onOuterAbort = () => {
      rejectGuard(new DOMException("Aborted", "AbortError"));
      controller.abort(outer?.reason);
    };
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      rejectGuard(new Error(`Send event timed out after ${timeoutMs}ms`));
      controller.abort();
    }, timeoutMs);

    try {
      const request = baseFetch(resource, { ...init, signal: controller.signal }).then(async response => {
        // The SDK removes its abort listener at headers, then calls json()
        // or text(). Drain a clone so the original stays readable by the SDK.
        if (!controller.signal.aborted) await response.clone().arrayBuffer();
        return response;
      });
      return await Promise.race([request, guard]);
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  };
}

/** Queue name for the SDK scheduler: messages and relations queue per room
 *  (order within a room is kept, rooms do not wait for each other); other
 *  events go out at once, as with the SDK default. */
export function queueMessagesPerRoom(event: SchedulableEvent): string | null {
  if (event.getType() === "m.room.message" || event.hasAssociation()) {
    return `message:${event.getRoomId() ?? ""}`;
  }
  return null;
}

/** SDK-side retry policy: wait out a rate limit, retry nothing else.
 *  SyncEngine owns the retries (backoff, maxRetries, the failed badge); SDK
 *  retries on top of them kept the event "sending" after SyncEngine had given
 *  up on the attempt, so its retry found the transaction still in flight. */
export function retryRateLimitOnly<E, Err extends { name?: string }>(
  retryRateLimit: (event: E | null, attempts: number, err: Err) => number,
): (event: E | null, attempts: number, err: Err) => number {
  return (event, attempts, err) =>
    err?.name === "M_LIMIT_EXCEEDED" ? retryRateLimit(event, attempts, err) : -1;
}
