/**
 * Transport of the /sync request.
 *
 * The SDK gives up on a /sync 80 s after its own poll time, whatever the
 * request is, and stops watching it once the headers are in. That fails in
 * three ways:
 *  - The first /sync of a large account can take the server longer than 80 s
 *    to build. It was cut off and asked for again, with a different filter, so
 *    the server started over.
 *  - After a WiFi ↔ cellular switch the long-poll stays on the dead connection
 *    and nothing arrives for up to 140 s.
 *  - A download that stops halfway has no deadline at all.
 * Here every attempt has its own deadline, the body is read before the
 * response is handed over, and a network switch repeats the request on the new
 * connection. /sync with the same `since` can be repeated safely, and the SDK
 * sees one slower request, not a disconnect (which costs a full room refresh).
 */

import type { FirstSyncStore } from "./first-sync-store";
import { startFirstSyncKeepAlive, stopFirstSyncKeepAlive } from "./first-sync-keep-alive";

type FetchFn = typeof globalThis.fetch;

/** No `since`: the server builds the whole account. */
export const FIRST_SYNC_HEADERS_MS = 300_000;
/** `timeout=0`: catching up, the server answers as soon as it can (SDK value). */
export const CATCH_UP_HEADERS_MS = 80_000;
/** Added to the long-poll time the server was asked to wait. */
export const LONG_POLL_GRACE_MS = 30_000;
/** Longest pause between two pieces of the body. */
export const BODY_STALL_MS = 60_000;
/** The same right after a network switch: the old connection may still work
 *  (cellular stays up for a while when WiFi joins), so a running download is
 *  only dropped once it has really stopped. */
export const BODY_STALL_AFTER_SWITCH_MS = 10_000;
/** Pauses before repeating a request the new network was not ready for. */
export const SWITCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const PROGRESS_INTERVAL_MS = 500;
const PROGRESS_LOG_INTERVAL_MS = 5_000;
/** The SDK has saved the first /sync before it asks for the next one; the
 *  margin covers a save that is still being written. */
export const FORGET_FIRST_SYNC_AFTER_MS = 60_000;

export interface FirstSyncProgress {
  /** waiting: no answer yet; downloading: body arriving; preparing: processed on the device. */
  phase: "waiting" | "downloading" | "preparing";
  bytes: number;
}

function syncParams(resource: RequestInfo | URL): URLSearchParams | null {
  const url = typeof resource === "string" ? resource : resource instanceof URL ? resource.href : resource.url;
  const [path, query = ""] = url.split("#", 1)[0].split("?", 2);
  return /\/_matrix\/client\/[^/]+\/sync$/.test(path) ? new URLSearchParams(query) : null;
}

function headersDeadline(params: URLSearchParams): number {
  if (!params.has("since")) return FIRST_SYNC_HEADERS_MS;
  const poll = Number(params.get("timeout")) || 0;
  return poll > 0 ? poll + LONG_POLL_GRACE_MS : CATCH_UP_HEADERS_MS;
}

class NetworkSwitchedError extends Error {}

interface Attempt {
  onSwitch: () => void;
}

export class SyncTransport {
  private readonly attempts = new Set<Attempt>();
  private firstSyncStore: FirstSyncStore | null = null;
  private firstSyncAt = 0;

  constructor(
    private readonly onFirstSyncProgress?: (progress: FirstSyncProgress) => void,
    private readonly baseFetch: FetchFn = (...args) => globalThis.fetch(...args),
  ) {}

  /** Where the first /sync of the current account is kept until the SDK has it. */
  useFirstSyncStore(store: FirstSyncStore | null): void {
    this.firstSyncStore = store;
    this.firstSyncAt = 0;
  }

  /** The network changed: repeat a waiting /sync on the new connection. */
  networkSwitched(): void {
    console.info(`[sync] network switched, ${this.attempts.size} /sync in progress`);
    for (const attempt of [...this.attempts]) attempt.onSwitch();
  }

  readonly fetch: FetchFn = async (resource, init) => {
    const params = syncParams(resource);
    if (!params) return this.baseFetch(resource, init);

    const store = this.firstSyncStore;
    if (params.has("since")) {
      stopFirstSyncKeepAlive();
      const response = await this.withRetries(resource, init, params);
      if (response.ok && store && store === this.firstSyncStore
        && Date.now() - this.firstSyncAt >= FORGET_FIRST_SYNC_AFTER_MS) {
        this.firstSyncStore = null;
        void store.clear();
      }
      return response;
    }

    const saved = await store?.load();
    if (saved) {
      console.info(`[sync] first /sync: continuing with the saved answer, ${saved.size} bytes`);
      this.firstSyncAt = Date.now();
      this.onFirstSyncProgress?.({ phase: "preparing", bytes: saved.size });
      return new Response(saved, { status: 200, headers: { "Content-Type": "application/json" } });
    }
    startFirstSyncKeepAlive();
    const response = await this.withRetries(resource, init, params);
    if (response.ok && store) {
      // Before the SDK gets it: processing it is where a weak phone may give up.
      const body = await response.blob();
      const startedAt = Date.now();
      await store.save(body);
      console.info(`[sync] first /sync: saved in ${Date.now() - startedAt}ms`);
      this.firstSyncAt = Date.now();
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
  };

  private async withRetries(
    resource: RequestInfo | URL, init: RequestInit | undefined, params: URLSearchParams,
  ): Promise<Response> {
    let retries: number | null = null;
    for (;;) {
      try {
        return await this.attempt(resource, init, params);
      } catch (e) {
        if (init?.signal?.aborted) throw e;
        if (e instanceof NetworkSwitchedError) {
          retries = 0;
          continue;
        }
        // Without a switch the SDK's own reconnect handles the failure.
        if (retries === null || retries >= SWITCH_RETRY_DELAYS_MS.length) throw e;
        await abortableDelay(SWITCH_RETRY_DELAYS_MS[retries++], init?.signal);
      }
    }
  }

  private async attempt(
    resource: RequestInfo | URL, init: RequestInit | undefined, params: URLSearchParams,
  ): Promise<Response> {
    const outer = init?.signal;
    if (outer?.aborted) throw new DOMException("Aborted", "AbortError");

    const report = params.has("since") ? undefined : this.onFirstSyncProgress;
    const controller = new AbortController();
    // Racing against the guard as well: a WebView may ignore the abort.
    let rejectGuard!: (error: Error) => void;
    const guard = new Promise<never>((_, reject) => { rejectGuard = reject; });
    guard.catch(() => { /* rejected after the attempt settled */ });
    const fail = (error: Error) => {
      rejectGuard(error);
      controller.abort();
    };
    const onOuterAbort = () => fail(new DOMException("Aborted", "AbortError"));
    outer?.addEventListener("abort", onOuterAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = (ms: number, error: () => Error) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(error()), ms);
    };
    const bodyDeadline = () => deadline(BODY_STALL_MS, () => new Error("/sync download stalled"));

    let inBody = false;
    const handle: Attempt = {
      onSwitch: () => {
        if (inBody) deadline(BODY_STALL_AFTER_SWITCH_MS, () => new NetworkSwitchedError("network switched"));
        else fail(new NetworkSwitchedError("network switched"));
      },
    };
    this.attempts.add(handle);

    const startedAt = Date.now();
    const run = async (): Promise<Response> => {
      const response = await this.baseFetch(resource, { ...init, signal: controller.signal });
      if (!response.ok || !response.body) return response;
      const headersAt = Date.now();
      inBody = true;
      bodyDeadline();
      const reader = response.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let bytes = 0;
      let reportedAt = 0;
      let loggedAt = headersAt;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value as Uint8Array<ArrayBuffer>);
        bytes += value.byteLength;
        bodyDeadline();
        if (report && Date.now() - reportedAt >= PROGRESS_INTERVAL_MS) {
          reportedAt = Date.now();
          report({ phase: "downloading", bytes });
        }
        if (!params.has("since") && Date.now() - loggedAt >= PROGRESS_LOG_INTERVAL_MS) {
          loggedAt = Date.now();
          console.info(`[sync] first /sync: ${bytes} bytes after ${loggedAt - headersAt}ms`);
        }
      }
      report?.({ phase: "preparing", bytes });
      if (!params.has("since")) {
        console.info(`[sync] first /sync: answer after ${headersAt - startedAt}ms,`
          + ` ${bytes} bytes in ${Date.now() - headersAt}ms`);
      }
      return new Response(new Blob(chunks), {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    };

    try {
      report?.({ phase: "waiting", bytes: 0 });
      const limit = headersDeadline(params);
      deadline(limit, () => new Error(`/sync got no answer in ${limit}ms`));
      return await Promise.race([run(), guard]);
    } finally {
      clearTimeout(timer);
      this.attempts.delete(handle);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }
}

function abortableDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The part of the SDK's HTTP API used here. */
interface SyncHttpApi {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  authedRequest: (...args: any[]) => Promise<any>;
}

/**
 * Hand the /sync deadline over to SyncTransport, and send the first /sync with
 * the uploaded filter's id instead of the same filter inline: a repeat (which
 * the SDK sends with the id) then joins the answer the server is already
 * building or has cached, instead of starting another one.
 */
export function attachSyncTransport(http: SyncHttpApi, firstSyncFilterId: () => string | undefined): void {
  const original = http.authedRequest.bind(http);
  http.authedRequest = (method, path, query, body, opts, ...rest) => {
    if (path !== "/sync") return original(method, path, query, body, opts, ...rest);
    const filterId = query && !query.since ? firstSyncFilterId() : undefined;
    return original(
      method, path, filterId ? { ...query, filter: filterId } : query, body,
      { ...opts, localTimeoutMs: undefined }, ...rest,
    );
  };
}
