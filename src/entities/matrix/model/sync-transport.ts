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

import { firstSyncGoesOn, startFirstSyncKeepAlive, stopFirstSyncKeepAlive } from "./first-sync-keep-alive";
import { FirstSyncLoad, SERVER_KEEPS_ANSWER_MS, type RequestEnd } from "./first-sync-load";
import { NOTHING_SAVED, type BodyChunks, type FirstSyncStore } from "./first-sync-store";
import { overslept } from "./overslept";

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
/** The same two for a first answer that is well under way: giving it up loses
 *  minutes, and after a gap in the network TCP may need 100 s to go on. */
export const BIG_BODY_STALL_MS = 120_000;
export const BIG_BODY_STALL_AFTER_SWITCH_MS = 30_000;
/** What arrived while the app was asleep is read within this time, and a
 *  connection that died meanwhile is found out. */
export const AFTER_SLEEP_MS = 10_000;
/** Pauses before repeating a request the new network was not ready for. */
export const SWITCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const PROGRESS_INTERVAL_MS = 500;
const PROGRESS_LOG_INTERVAL_MS = 10_000;
/** 20 MB take seven minutes at this speed: worth telling the user, once it has
 *  been like that for so long. */
export const SLOW_BYTES_PER_S = 50_000;
export const SLOW_AFTER_MS = 30_000;
/** The SDK has saved the first /sync before it asks for the next one; the
 *  margin covers a save that is still being written. */
export const FORGET_FIRST_SYNC_AFTER_MS = 60_000;
/** The local copy is a convenience: a database that never answers must not hold
 *  up the first /sync. Reading it is worth more, a miss costs minutes. */
export const STORE_LOAD_LIMIT_MS = 30_000;
export const STORE_SAVE_LIMIT_MS = 20_000;
/** An answer the phone does not get through (out of memory, closed too early) is
 *  not tried for ever: after this many attempts the user decides. The second
 *  time it is also downloaded anew, in case the copy is what breaks it. */
export const FIRST_SYNC_ATTEMPTS = 3;

export interface FirstSyncProgress {
  /** waiting: no answer yet; downloading: body arriving; preparing: processed on
   *  the device; failed: the device did not get through it, see retryFirstSync(). */
  phase: "waiting" | "downloading" | "preparing" | "failed";
  bytes: number;
  /** While downloading: another network may be faster. */
  slow?: boolean;
}

function syncParams(resource: RequestInfo | URL): URLSearchParams | null {
  const [path, query = ""] = urlOf(resource).split("#", 1)[0].split("?", 2);
  return /\/_matrix\/client\/[^/]+\/sync$/.test(path) ? new URLSearchParams(query) : null;
}

function urlOf(resource: RequestInfo | URL): string {
  return typeof resource === "string" ? resource : resource instanceof URL ? resource.href : resource.url;
}

function headersDeadline(params: URLSearchParams): number {
  if (!params.has("since")) return FIRST_SYNC_HEADERS_MS;
  const poll = Number(params.get("timeout")) || 0;
  return poll > 0 ? poll + LONG_POLL_GRACE_MS : CATCH_UP_HEADERS_MS;
}

/** After a network switch the server is asked for what it has right now: the
 *  long-poll answers only with the next message, up to a minute later. */
function withoutLongPoll(resource: RequestInfo | URL, params: URLSearchParams): RequestInfo | URL {
  if (!params.has("since") || resource instanceof Request) return resource;
  return urlOf(resource).replace(/([?&]timeout=)\d+/, (_, name: string) => `${name}0`);
}

/** Ended by us, not by the connection. */
class RequestEnded extends Error {
  constructor(readonly end: RequestEnd, message: string) { super(message); }
}

/** `fallback` when `work` takes longer than `ms`; the work itself goes on. */
function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** An error page or a cut answer is not worth keeping for the next start. */
function looksLikeJson(chunks: BodyChunks): boolean {
  const visible = (byte: number) => byte > 0x20;
  return chunks[0]?.find(visible) === 0x7b // {
    && chunks[chunks.length - 1].slice(-16).reverse().find(visible) === 0x7d; // }
}

const sizeOf = (chunks: BodyChunks | null) => chunks?.reduce((bytes, chunk) => bytes + chunk.byteLength, 0) ?? 0;
const seconds = (since: number) => `${Math.round((Date.now() - since) / 1000)} s`;

interface Attempt {
  onSwitch: () => void;
}

/** `chunks`: the complete body, read here; null when there is none to read. */
interface Answer {
  response: Response;
  chunks: BodyChunks | null;
}

/** Empties `chunks`: the Blob is a copy, and an old phone has no room for both. */
function toResponse({ response, chunks }: Answer): Response {
  if (!chunks) return response;
  const body = new Blob(chunks);
  chunks.length = 0;
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export class SyncTransport {
  private readonly attempts = new Set<Attempt>();
  private load = new FirstSyncLoad(null);
  private onRetry: (() => void) | null = null;
  /** The user has asked to go on after this many attempts. */
  private confirmedAttempts = 0;
  /** Requests for the first answer, over all servers. For the log only. */
  private readonly asked = { count: 0, firstAt: 0, host: "", answeredAt: 0, keptUntil: 0 };

  constructor(
    private readonly onFirstSyncProgress?: (progress: FirstSyncProgress) => void,
    private readonly baseFetch: FetchFn = (...args) => globalThis.fetch(...args),
  ) {}

  /** A new SDK client: where the first /sync of its account is kept until the
   *  SDK has it, and whether it stays longer (the SDK cannot save it). */
  useFirstSyncStore(store: FirstSyncStore | null, keepCopy?: () => boolean): void {
    // Sign-out or account switch: an answer still being written is dropped.
    if (!store) this.load.store?.close();
    this.load = new FirstSyncLoad(store, keepCopy);
  }

  /** The SDK is given an answer saved by an earlier start of the app. */
  get replaying(): boolean { return this.load.replaying; }

  /** Why the sync watchdog should leave the first /sync alone, or null. */
  reasonToWait(): string | null { return this.load.reasonToWait(); }

  /** The first answer: this server is only left when it does not answer any more. */
  get worthKeepingServer(): boolean { return this.load.worthKeeping; }

  /** The user's answer to the phase "failed". */
  retryFirstSync(): void { this.onRetry?.(); }

  /** The network changed: repeat a waiting /sync on the new connection. */
  networkSwitched(): void {
    console.info(`[sync] network switched, ${this.attempts.size} /sync in progress`);
    for (const attempt of [...this.attempts]) attempt.onSwitch();
  }

  readonly fetch: FetchFn = (resource, init) => {
    const params = syncParams(resource);
    if (!params) return this.baseFetch(resource, init);
    return params.has("since") ? this.nextSync(resource, init, params) : this.firstSync(resource, init, params);
  };

  private async nextSync(
    resource: RequestInfo | URL, init: RequestInit | undefined, params: URLSearchParams,
  ): Promise<Response> {
    const { load } = this;
    stopFirstSyncKeepAlive();
    if (load.attempts > 0) {
      console.info(`[sync] first /sync: processed and stored in ${seconds(load.handedOverAt)}`);
      load.processed();
      this.confirmedAttempts = 0;
      void load.store?.setAttempts(0);
    }
    const answer = await this.withRetries(resource, init, params, load.bigCatchUp ? FIRST_SYNC_HEADERS_MS : 0);
    if (answer.response.ok) {
      load.caughtUp();
      if (load.store && !load.keepCopy() && Date.now() - load.handedOverAt >= FORGET_FIRST_SYNC_AFTER_MS) {
        void load.store.clear();
        load.store = null;
      }
    }
    return toResponse(answer);
  }

  private async firstSync(
    resource: RequestInfo | URL, init: RequestInit | undefined, params: URLSearchParams,
  ): Promise<Response> {
    const { load } = this;
    const { store } = load;
    const signal = init?.signal;
    // Also for a saved answer: processing it is what must not be cut off.
    startFirstSyncKeepAlive();
    let saved = store ? await within(STORE_LOAD_LIMIT_MS, store.load(), NOTHING_SAVED) : NOTHING_SAVED;
    throwIfAborted(signal);
    load.attempts = Math.max(load.attempts, saved.attempts);
    if (load.attempts > this.confirmedAttempts && load.attempts % FIRST_SYNC_ATTEMPTS === 0) {
      await this.askUser(load, sizeOf(saved.chunks), signal);
      if (load.attempts > FIRST_SYNC_ATTEMPTS) {
        saved = NOTHING_SAVED;
        load.attempts = this.confirmedAttempts = 0;
        if (store) await within(STORE_SAVE_LIMIT_MS, store.clear(), undefined);
      }
    }

    let answer: Answer;
    if (saved.chunks) {
      console.info(`[sync] first /sync: continuing with the answer saved ${seconds(saved.savedAt)} ago,`
        + ` ${sizeOf(saved.chunks)} bytes, attempt ${load.attempts + 1}`);
      const response = new Response(null, { status: 200, headers: { "Content-Type": "application/json" } });
      answer = { response, chunks: saved.chunks };
    } else {
      answer = await this.withRetries(resource, init, params, 0, load);
      if (!answer.response.ok) return answer.response;
      if (answer.chunks && !looksLikeJson(answer.chunks)) {
        // The SDK rejects it and asks again: nothing to save, no fault of the device.
        load.broken("cut");
        return toResponse(answer);
      }
      if (store && answer.chunks) {
        // Before the SDK gets it: processing it is where a weak phone may give up.
        const startedAt = Date.now();
        await within(STORE_SAVE_LIMIT_MS, store.save(answer.chunks), undefined);
        console.info(`[sync] first /sync: saved in ${Date.now() - startedAt} ms`);
      }
    }
    // Counted before as well, the page may not survive it.
    load.attempts++;
    if (store) await within(STORE_SAVE_LIMIT_MS, store.setAttempts(load.attempts), undefined);
    throwIfAborted(signal);
    load.handedOver(!!saved.chunks);
    if (saved.chunks) this.onFirstSyncProgress?.({ phase: "preparing", bytes: sizeOf(saved.chunks) });
    return toResponse(answer);
  }

  private async askUser(load: FirstSyncLoad, bytes: number, signal?: AbortSignal | null): Promise<void> {
    console.info(`[sync] first /sync: not processed in ${load.attempts} attempts, waiting for the user`);
    load.askingUser();
    stopFirstSyncKeepAlive();
    this.onFirstSyncProgress?.({ phase: "failed", bytes });
    try {
      await new Promise<void>((resolve, reject) => {
        this.onRetry = resolve;
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    } finally {
      this.onRetry = null;
    }
    console.info("[sync] first /sync: the user tries again");
    this.onFirstSyncProgress?.({ phase: "preparing", bytes });
    this.confirmedAttempts = load.attempts;
    startFirstSyncKeepAlive();
  }

  /** `first`: the state of a first /sync, which is also logged step by step. */
  private async withRetries(
    resource: RequestInfo | URL, init: RequestInit | undefined, params: URLSearchParams,
    atLeastMs: number, first?: FirstSyncLoad,
  ): Promise<Answer> {
    const headersMs = Math.max(headersDeadline(params), atLeastMs);
    let retries: number | null = null;
    for (;;) {
      if (first) this.logRequest(resource);
      // The keep-alive may have ended by itself since the last one.
      if (first?.requested()) firstSyncGoesOn();
      const startedAt = Date.now();
      try {
        const answer = await this.attempt(resource, init, headersMs, first);
        if (first && !answer.response.ok) {
          first.broken("refused");
          this.logEnd("refused", startedAt, `HTTP ${answer.response.status}`);
        }
        return answer;
      } catch (e) {
        if (init?.signal?.aborted) throw e;
        const end = e instanceof RequestEnded ? e.end : "cut";
        const again = first ? first.broken(end) : end === "switched";
        if (first) this.logEnd(end, startedAt, (e as Error).message);
        if (again) {
          retries = 0;
          resource = withoutLongPoll(resource, params);
          continue;
        }
        // Otherwise the SDK's own reconnect handles the failure.
        if (retries === null || retries >= SWITCH_RETRY_DELAYS_MS.length) throw e;
        await abortableDelay(SWITCH_RETRY_DELAYS_MS[retries++], init?.signal);
      }
    }
  }

  /** Which server is asked for the first answer, and whether it has to start over. */
  private logRequest(resource: RequestInfo | URL): void {
    const { asked } = this;
    const host = urlOf(resource).split("/")[2] ?? "";
    let note = "";
    if (++asked.count === 1) {
      asked.firstAt = Date.now();
    } else {
      const elsewhere = host !== asked.host;
      const tooLate = Date.now() > asked.keptUntil;
      if (elsewhere || tooLate) asked.answeredAt = 0;
      note = `, ${seconds(asked.firstAt)} after the first: `
        + (elsewhere ? "another server, computed from zero" : tooLate ? "computed again" : "the server may still have it");
    }
    asked.host = host;
    console.info(`[sync] first /sync: request ${asked.count} to ${host}${note}`);
  }

  private logEnd(end: RequestEnd, startedAt: number, why: string): void {
    const { asked } = this;
    asked.keptUntil = end === "asleep" ? 0 : (asked.answeredAt || Date.now()) + SERVER_KEEPS_ANSWER_MS;
    console.info(`[sync] first /sync: ended after ${seconds(startedAt)}: ${why}`);
  }

  private async attempt(
    resource: RequestInfo | URL, init: RequestInit | undefined, headersMs: number, first?: FirstSyncLoad,
  ): Promise<Answer> {
    const outer = init?.signal;
    throwIfAborted(outer);

    const report = first ? this.onFirstSyncProgress : undefined;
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
    let dueAt = Infinity;
    let wokeAt = -Infinity;
    const noticeSleep = () => { if (overslept(dueAt)) wokeAt = Date.now(); };
    const deadline = (ms: number, error: () => Error) => {
      clearTimeout(timer);
      noticeSleep();
      dueAt = Date.now() + ms;
      timer = setTimeout(() => {
        if (first && overslept(dueAt)) deadline(AFTER_SLEEP_MS, error);
        else fail(error());
      }, ms);
    };
    // Once the network has changed, this download is on the old connection to its
    // end: whatever stops it from now on means "repeat it on the new one".
    let switched = false;
    const bodyDeadline = () => {
      const big = !!first?.wellUnderWay;
      if (switched) {
        deadline(big ? BIG_BODY_STALL_AFTER_SWITCH_MS : BODY_STALL_AFTER_SWITCH_MS,
          () => new RequestEnded("switched", "network switched"));
      } else {
        deadline(big ? BIG_BODY_STALL_MS : BODY_STALL_MS, () => new RequestEnded("silent", "/sync download stalled"));
      }
    };

    let inBody = false;
    const handle: Attempt = {
      onSwitch: () => {
        if (!inBody) {
          fail(new RequestEnded("switched", "network switched"));
          return;
        }
        switched = true;
        bodyDeadline();
      },
    };
    this.attempts.add(handle);

    const startedAt = Date.now();
    let meter: ReturnType<typeof setInterval> | undefined;
    const run = async (): Promise<Answer> => {
      const response = await this.baseFetch(resource, { ...init, signal: controller.signal });
      throwIfAborted(controller.signal);
      if (!response.ok || !response.body) return { response, chunks: null };
      const headersAt = Date.now();
      const chunks: BodyChunks = [];
      let bytes = 0;
      let slow = false;
      let reportedAt = 0;
      const reportDownload = () => {
        reportedAt = Date.now();
        report?.({ phase: "downloading", bytes, slow });
      };
      inBody = true;
      if (first) {
        first.arriving(0);
        this.asked.answeredAt ||= headersAt;
        let mark = { at: headersAt, bytes: 0 };
        // By the clock, so that a download that stands still is seen as well.
        meter = setInterval(() => {
          const now = Date.now();
          console.info(`[sync] first /sync: ${bytes} bytes after ${now - headersAt} ms`);
          if (now - mark.at >= SLOW_AFTER_MS) {
            slow = (bytes - mark.bytes) * 1_000 < SLOW_BYTES_PER_S * (now - mark.at);
            mark = { at: now, bytes };
          }
          reportDownload();
        }, PROGRESS_LOG_INTERVAL_MS);
      }
      bodyDeadline();
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        throwIfAborted(controller.signal);
        if (done) break;
        chunks.push(value as Uint8Array<ArrayBuffer>);
        bytes += value.byteLength;
        if (first) {
          first.arriving(bytes);
          firstSyncGoesOn();
          if (Date.now() - reportedAt >= PROGRESS_INTERVAL_MS) reportDownload();
        }
        bodyDeadline();
      }
      report?.({ phase: "preparing", bytes });
      if (first) {
        console.info(`[sync] first /sync: answer after ${headersAt - startedAt} ms,`
          + ` ${bytes} bytes in ${Date.now() - headersAt} ms`);
      }
      return { response, chunks };
    };

    try {
      report?.({ phase: "waiting", bytes: 0 });
      deadline(headersMs, () => new RequestEnded("silent", `/sync got no answer in ${headersMs} ms`));
      return await Promise.race([run(), guard]);
    } catch (e) {
      if (outer?.aborted) throw e;
      if (switched) throw new RequestEnded("switched", String(e));
      noticeSleep();
      if (first && Date.now() - wokeAt <= 2 * AFTER_SLEEP_MS) throw new RequestEnded("asleep", `the app was asleep; ${e}`);
      throw e;
    } finally {
      clearTimeout(timer);
      clearInterval(meter);
      this.attempts.delete(handle);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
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
