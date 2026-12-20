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

/** Deadline for one event-send request, until response headers. Shorter than
 *  SyncEngine's SEND_EVENT_TIMEOUT_MS (20 s), so the SDK has already
 *  marked the event NOT_SENT when SyncEngine retries it. */
export const SEND_EVENT_NETWORK_TIMEOUT_MS = 15_000;

/** Event sends and redactions: both are small PUTs whose hang blocks the
 *  room's outbound queue in SyncEngine. */
const SEND_EVENT_PATH = /\/_matrix\/client\/[^/]+\/rooms\/([^/]+)\/(send|redact)\/([^/]+)\/([^/]+)\/?$/;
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

/** Age at which a SENDING/QUEUED/ENCRYPTING local echo can no longer be a
 *  live in-flight attempt. The fetch deadline (SEND_EVENT_NETWORK_TIMEOUT_MS)
 *  bounds the PUT itself, but an echo can still be orphaned in these states —
 *  a wedged scheduler head behind a rate-limit backoff, an SDK-side
 *  encryption hang, or an abandoned promise after a WebView sleep/kill.
 *  Soft-polling such an echo (SendInFlightError) only burns the budget and
 *  ends in the failed badge while the room FIFO stays blocked, so an echo
 *  older than this is resent instead — the server dedupes by txnId, so a
 *  send that did land returns the same event. 60 s is well past the 15 s
 *  PUT deadline plus a rate-limit hop, and past SyncEngine's first retry
 *  (≈20 s timeout + backoff), so a legitimately in-flight attempt is never
 *  duplicated on the first retry. */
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
  return (resource, init) => {
    if (!isEventSendRequest(resource, init, pendingEventType)) return baseFetch(resource, init);

    const controller = new AbortController();
    const outer = init?.signal;
    const onOuterAbort = (): void => controller.abort(outer?.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener("abort", onOuterAbort, { once: true });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    return baseFetch(resource, { ...init, signal: controller.signal })
      .catch((e: unknown) => {
        if (timedOut) throw new Error(`Send event timed out after ${timeoutMs}ms`);
        throw e;
      })
      .finally(() => {
        clearTimeout(timer);
        outer?.removeEventListener("abort", onOuterAbort);
      });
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
