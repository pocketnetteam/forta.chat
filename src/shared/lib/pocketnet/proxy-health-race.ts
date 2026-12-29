/**
 * Parallel gateway health race + Local Node Proxy ping (donor softping /
 * wait.ready + directdialog gate).
 *
 * Decision window ≠ request abort: after {@link PROXY_OFFER_DECISION_MS} we
 * evaluate whether to offer Local; gateway pings keep their own longer timeout
 * and may still win later (late winner / dialog dismiss).
 */

import { discardResponse, withRequestDeadline } from "./request-deadline";

/** When to decide Local offer if no remote has answered yet. */
export const PROXY_OFFER_DECISION_MS = 4_000;

/** Per-gateway getnodeinfo ceiling — do not tie to the offer decision window. */
export const PROXY_GATEWAY_PING_TIMEOUT_MS = 10_000;

/** @deprecated Prefer {@link PROXY_OFFER_DECISION_MS}. */
export const PROXY_RACE_BUDGET_MS = PROXY_OFFER_DECISION_MS;

export interface GatewayPingResult {
  url: string;
  ok: boolean;
  error?: string;
}

export interface RaceGatewaysResult {
  /** First gateway that answered by the time the decision promise resolves. */
  winner: string | null;
  results: GatewayPingResult[];
}

export interface PingGatewayOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: () => number;
  /**
   * Fired when a gateway succeeds after the decision promise already resolved
   * with no winner (in-flight request completed late).
   */
  onLateWinner?: (url: string) => void;
}

// The offer, revive checks and Settings can overlap while a gateway is slow.
const activePings = new WeakMap<typeof fetch, Map<string, Promise<GatewayPingResult>>>();

/** POST getnodeinfo to a gateway base URL (`https://host:8899`). */
export function pingGateway(
  baseUrl: string,
  opts: PingGatewayOptions = {},
): Promise<GatewayPingResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? PROXY_GATEWAY_PING_TIMEOUT_MS;
  const key = `${timeoutMs}:${baseUrl}`;
  const pending = activePings.get(doFetch) ?? new Map<string, Promise<GatewayPingResult>>();
  const existing = pending.get(key);
  if (existing) return existing;

  activePings.set(doFetch, pending);
  const url = `${baseUrl.replace(/\/+$/, "")}/rpc/getnodeinfo`;
  const run = withRequestDeadline(timeoutMs, async (controller) => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "getnodeinfo", parameters: [] }),
      signal: controller?.signal,
    });
    if (!res.ok) {
      discardResponse(res, controller);
      return { url: baseUrl, ok: false, error: `HTTP ${res.status}` };
    }
    await res.json();
    return { url: baseUrl, ok: true };
  }).catch((e: unknown) => ({
    url: baseUrl,
    ok: false,
    error: e instanceof Error ? e.message : String(e),
  })).finally(() => pending.delete(key));
  pending.set(key, run);
  return run;
}

/**
 * Ping all gateways in parallel. Resolves at `decisionMs` (or earlier on first
 * success / all settled). In-flight pings are **not** aborted at decision time —
 * a late success calls `opts.onLateWinner`.
 */
export async function raceGateways(
  urls: readonly string[],
  decisionMs: number = PROXY_OFFER_DECISION_MS,
  opts: PingGatewayOptions = {},
): Promise<RaceGatewaysResult> {
  if (urls.length === 0) {
    return { winner: null, results: [] };
  }

  const pingTimeout = opts.timeoutMs ?? PROXY_GATEWAY_PING_TIMEOUT_MS;
  const results: GatewayPingResult[] = [];
  let winner: string | null = null;

  await new Promise<void>((resolve) => {
    let settled = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };

    const decisionTimer = setTimeout(finish, decisionMs);

    for (const base of urls) {
      void pingGateway(base, { ...opts, timeoutMs: pingTimeout }).then((r) => {
        results.push(r);
        if (r.ok) {
          if (winner == null) {
            winner = r.url;
            if (done) {
              opts.onLateWinner?.(r.url);
            }
          }
        }
        settled += 1;
        if (winner != null || settled >= urls.length) {
          clearTimeout(decisionTimer);
          finish();
        }
      });
    }
  });

  return { winner, results };
}

export interface PingLocalOptions {
  ping?: () => Promise<boolean>;
  timeoutMs?: number;
}

/**
 * Local readiness sample for the offer decision window.
 * Does not abort Local Node init — only bounds how long we wait to say "ready".
 */
export async function pingLocal(opts: PingLocalOptions = {}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? PROXY_OFFER_DECISION_MS;
  const ping =
    opts.ping ??
    (async () => {
      const { getSharedLocalNodeProxy } = await import("./local-node");
      return getSharedLocalNodeProxy().ping(timeoutMs);
    });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ping().catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
