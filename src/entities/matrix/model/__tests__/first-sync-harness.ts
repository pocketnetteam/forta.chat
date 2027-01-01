/**
 * The first load of an account, end to end: the real MatrixClientService, SDK,
 * SyncTransport and IndexedDB stores (fake-indexeddb) against a simulated
 * Synapse and phone network. On a virtual clock, so that minutes of waiting
 * take milliseconds.
 */
import "fake-indexeddb/auto";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import axios from "axios";
import { vi } from "vitest";
import { MatrixClientService } from "../matrix-client";
import type { BodyChunks } from "../first-sync-store";
import type { FirstSyncProgress } from "../sync-transport";

const realImmediate = globalThis.setImmediate;

/** Lets the work that needs no time (fake-indexeddb, streams) finish. */
export async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => realImmediate(r));
}

/** No databases, no localStorage. */
export function freshPhone(): void {
  const factory = new FakeIDBFactory();
  for (const target of new Set([globalThis, typeof window === "undefined" ? globalThis : window])) {
    Object.defineProperty(target, "indexedDB", { value: factory, configurable: true, writable: true });
  }
  if (typeof localStorage !== "undefined") localStorage.clear();
}

export function useVirtualClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: new Date("2026-12-31T08:00:00Z"),
  });
}

export async function advance(ms: number, step = 1_000): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
    await settle(6);
  }
}

/** Android freezes the app: nothing runs, then all overdue timers fire at once.
 *  What the phone had received by then is still there, the connections are not. */
export async function sleep(server: SimServer, ms: number): Promise<void> {
  server.loseConnections();
  (setTimeout as unknown as { clock: { jump(ms: number): void } }).clock.jump(ms);
  await settle();
}

export function muteConsole(): void {
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
}

export const toChunks = (...parts: string[]): BodyChunks =>
  parts.map((part) => new TextEncoder().encode(part) as Uint8Array<ArrayBuffer>);

export const textOf = async (chunks: BodyChunks | null): Promise<string | null> =>
  chunks && new Response(new Blob(chunks)).text();

/** Keys of everything the raw-answer database holds. */
export async function savedAnswerKeys(): Promise<string[]> {
  if (!(await indexedDB.databases()).some((d) => d.name === "forta-first-sync")) return [];
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("forta-first-sync");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const keys = db.transaction("answers").objectStore("answers").getAllKeys();
      keys.onerror = () => reject(keys.error);
      keys.onsuccess = () => { db.close(); resolve(keys.result.map(String)); };
    };
  });
}

export const PRIMARY = "matrix.pocketnet.app";
export const MIRROR = "matrix.2.pocketnet.app";

/**
 * What a server does from some moment on:
 * refused: connections are closed at once; silent: they get no answer any more;
 * busy: 502 for /sync; stuck: /sync gets no answer, everything else works;
 * freezing: the first answer stops after its first piece, as some networks do.
 */
export type Fault = "refused" | "silent" | "busy" | "stuck" | "freezing";

export interface ServerOptions {
  /** Time Synapse needs to build the first answer. */
  buildMs: number;
  /** Time its body needs to arrive. */
  bodyMs: number;
  bodyPieces?: number;
  /** Pads the body to this size. */
  bytes?: number;
  /** A gap in the network in the middle of the body. */
  pauseAfter?: { bytes: number; ms: number };
  rooms?: number;
  /** Time the server needs for the request after the first answer. */
  catchUpMs?: number;
  /** A request without a byte for this long is cut by the proxy. */
  proxyLimitMs?: number;
  /** Cuts the n-th request (0-based) for the first answer after so many ms. */
  cutAfter?: (requestNo: number) => number | null;
  /** Pieces the phone had already received when the network changed. */
  bufferedAtSwitch?: number;
}

export interface SyncRequest { atS: number; host: string; since: string | null; timeout: string | null; joined: boolean }

interface Connection { host: string; silent: boolean; lost: boolean; buffered: number; cut: (() => void) | null }

const lost = () => new TypeError("Failed to fetch");
const aborted = () => new DOMException("Aborted", "AbortError");
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Synapse computes on after the phone is gone, joins a repeated request to the
 *  running computation and keeps a finished answer for two minutes. */
export class SimServer {
  readonly syncs: SyncRequest[] = [];
  /** How often a first answer was computed. */
  computations = 0;
  catchUps = 0;
  private readonly t0 = Date.now();
  private readonly computing = new Map<string, { readyAt: number }>();
  private readonly connections = new Set<Connection>();
  private readonly faults = new Map<string, Fault>();
  private firstRequests = 0;

  constructor(readonly o: ServerOptions) {}

  nowS(): number { return Math.round((Date.now() - this.t0) / 1000); }

  /** Requests for the first answer. */
  get first(): SyncRequest[] { return this.syncs.filter((r) => !r.since); }

  /** Wi-Fi → mobile: what runs on the old connection never ends. */
  switchNetwork(): void {
    for (const c of this.connections) { c.silent = true; c.buffered = this.o.bufferedAtSwitch ?? 0; }
  }

  loseConnections(): void {
    for (const c of this.connections) c.lost = true;
  }

  fail(host: string, fault: Fault): void {
    this.faults.set(host, fault);
    for (const c of [...this.connections].filter((x) => x.host === host)) {
      if (fault === "silent") c.silent = true;
      if (fault === "refused") c.cut?.();
    }
  }

  recover(host: string): void { this.faults.delete(host); }

  /** GET /versions of the app itself, before it uses a server. */
  probe(url: string): Promise<{ status: number; data: object }> {
    const fault = this.faults.get(new URL(url).host);
    if (fault === "refused") return Promise.reject(lost());
    if (fault === "silent") return new Promise((_, reject) => setTimeout(() => reject(lost()), 4_000));
    return Promise.resolve({ status: 200, data: {} });
  }

  firstBody(): string {
    const join: Record<string, unknown> = {};
    for (let i = 0; i < (this.o.rooms ?? 3); i++) {
      join[`!r${i}:hs`] = {
        state: { events: [
          { type: "m.room.create", state_key: "", sender: "@a:hs", event_id: `$c${i}`, origin_server_ts: 1, content: { creator: "@a:hs" } },
          { type: "m.room.member", state_key: "@u:hs", sender: "@u:hs", event_id: `$m${i}`, origin_server_ts: 2, content: { membership: "join" } },
        ] },
        timeline: { events: [
          { type: "m.room.message", sender: "@a:hs", event_id: `$t${i}`, origin_server_ts: 3, content: { msgtype: "m.text", body: "hi" } },
        ], limited: true, prev_batch: "p" },
        ephemeral: { events: [] }, account_data: { events: [] }, unread_notifications: {},
      };
    }
    const body = JSON.stringify({ next_batch: "s1", rooms: { join } });
    return `${body.slice(0, -1)}${" ".repeat(Math.max(0, (this.o.bytes ?? 0) - body.length))}}`;
  }

  readonly fetch: typeof fetch = (resource, init) => this.answer(new URL(String(resource)), init);

  protected async answer(url: URL, init?: RequestInit): Promise<Response> {
    const signal = init?.signal;
    const fault = this.faults.get(url.host);
    const isSync = url.pathname.endsWith("/sync");
    const since = url.searchParams.get("since");
    const request: SyncRequest = {
      atS: this.nowS(), host: url.host, since, timeout: url.searchParams.get("timeout"), joined: false,
    };
    if (isSync) this.syncs.push(request);
    if (signal?.aborted) throw aborted();
    if (fault === "refused") throw lost();
    if (fault === "silent" || (isSync && fault === "stuck")) return this.never(signal);
    if (!isSync) return this.other(url);
    if (fault === "busy") return json({ errcode: "M_UNKNOWN" }, 502);

    const c: Connection = { host: url.host, silent: false, lost: false, buffered: 0, cut: null };
    this.connections.add(c);
    signal?.addEventListener("abort", () => this.connections.delete(c), { once: true });
    return since ? this.nextAnswer(request, c, signal) : this.firstAnswer(request, c, signal, fault === "freezing");
  }

  private other(url: URL): Response {
    if (url.pathname.endsWith("/login")) return json({ user_id: "@u:hs", access_token: "t", device_id: "D" });
    if (url.pathname.endsWith("/filter")) return json({ filter_id: "f1" });
    if (url.pathname.endsWith("/versions")) return json({ versions: ["v1.1", "r0.6.1"] });
    if (url.pathname.includes("/pushrules")) return json({ global: {} });
    return json({});
  }

  /** The running or finished computation for this request, or a new one. */
  private compute(request: SyncRequest, ms: number): { readyAt: number; fresh: boolean } {
    const key = `${request.host}|${request.since}|${request.timeout}`;
    const known = this.computing.get(key);
    if (known && Date.now() <= known.readyAt + 120_000) {
      request.joined = true;
      return { ...known, fresh: false };
    }
    const entry = { readyAt: Date.now() + ms };
    this.computing.set(key, entry);
    return { ...entry, fresh: true };
  }

  private async nextAnswer(request: SyncRequest, c: Connection, signal?: AbortSignal | null): Promise<Response> {
    let ms = Number(request.timeout) || 0;
    if (request.since === "s1" && this.o.catchUpMs) {
      const { readyAt, fresh } = this.compute(request, this.o.catchUpMs);
      if (fresh) this.catchUps++;
      ms = readyAt - Date.now();
    }
    await this.pause(ms, c, signal);
    return json({ next_batch: `${request.since}+` });
  }

  private async firstAnswer(
    request: SyncRequest, c: Connection, signal: AbortSignal | null | undefined, freezing: boolean,
  ): Promise<Response> {
    const cut = this.o.cutAfter?.(this.firstRequests++) ?? null;
    const cutAt = cut === null ? Infinity : Date.now() + cut;
    const { readyAt, fresh } = this.compute(request, this.o.buildMs);
    if (fresh) this.computations++;
    const proxyCutsAt = this.o.proxyLimitMs ? Date.now() + this.o.proxyLimitMs : Infinity;
    await this.pause(readyAt - Date.now(), c, signal, Math.min(cutAt, proxyCutsAt));

    const bytes = new TextEncoder().encode(this.firstBody());
    const pieces = this.o.bodyPieces ?? 20;
    const size = Math.ceil(bytes.length / pieces);
    let i = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull: async (stream) => {
        if (i >= pieces) return stream.close();
        try {
          if (freezing && i > 0) await this.never(signal);
          const gap = this.o.pauseAfter && Math.floor(this.o.pauseAfter.bytes / size) === i ? this.o.pauseAfter.ms : 0;
          await this.pause(this.o.bodyMs / pieces + gap, c, signal, cutAt);
        } catch (e) {
          return stream.error(e);
        }
        stream.enqueue(bytes.slice(i * size, ++i * size));
      },
    }, { highWaterMark: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }

  private never(signal?: AbortSignal | null): Promise<never> {
    return new Promise((_, reject) => {
      if (signal?.aborted) reject(aborted());
      else signal?.addEventListener("abort", () => reject(aborted()), { once: true });
    });
  }

  private pause(ms: number, c: Connection, signal?: AbortSignal | null, cutAt = Infinity): Promise<void> {
    if (c.lost) return Promise.reject(new TypeError("network error"));
    if (c.silent) return c.buffered-- > 0 ? Promise.resolve() : this.never(signal);
    return new Promise((resolve, reject) => {
      const cutIn = cutAt - Date.now();
      const end = (error?: Error) => {
        clearTimeout(timer);
        c.cut = null;
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => end(aborted());
      const timer = setTimeout(() => {
        if (cutIn <= ms) end(lost());
        // Silent since: the abort still ends it.
        else if (!c.silent || c.buffered-- > 0) end();
      }, Math.max(0, Math.min(ms, cutIn)));
      c.cut = () => end(lost());
      if (signal?.aborted) end(aborted());
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface App {
  service: MatrixClientService;
  /** Sync states and steps with their second, e.g. "331s PREPARED". */
  log: string[];
  progress: FirstSyncProgress[];
  /** Second in which the SDK had the account, or null. */
  loadedAtS: () => number | null;
}

type Handlers = Parameters<MatrixClientService["setHandlers"]>[0];

/** Opens the app: signs in and starts to sync. The handlers are added to the log's own. */
export async function startApp(
  server: SimServer,
  handlersOf: Handlers | ((service: MatrixClientService) => Handlers) = {},
): Promise<App> {
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(axios, "get").mockImplementation(((url: string) => server.probe(url)) as typeof axios.get);
  const service = new MatrixClientService(PRIMARY);
  service.setCredentials({ username: "u", password: "p", address: "addr" } as never);
  const handlers = typeof handlersOf === "function" ? handlersOf(service) : handlersOf;
  const log: string[] = [];
  const progress: FirstSyncProgress[] = [];
  let loadedAt: number | null = null;
  service.setHandlers({
    ...handlers,
    onSync: (state, info) => {
      log.push(`${server.nowS()}s ${state}`);
      if (state === "PREPARED") loadedAt ??= server.nowS();
      handlers.onSync?.(state, info);
    },
    onFirstSyncProgress: (p) => {
      progress.push(p);
      if (p.phase !== "downloading") log.push(`${server.nowS()}s [${p.phase}]`);
      handlers.onFirstSyncProgress?.(p);
    },
  });
  const init = service.init();
  for (let i = 0; i < 400 && !service.isReady(); i++) await advance(100, 100);
  await init;
  return { service, log, progress, loadedAtS: () => loadedAt };
}

/** Lets time pass until the account is loaded, at most `limitMs`. */
export async function untilLoaded(app: App, limitMs = 3_600_000): Promise<number | null> {
  for (let t = 0; t < limitMs && app.loadedAtS() === null; t += 20_000) await advance(20_000);
  return app.loadedAtS();
}
