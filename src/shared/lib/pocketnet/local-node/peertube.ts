import { discardResponse, withRequestDeadline } from "../request-deadline";
import { LOCAL_NODE_CONSTANTS } from "./constants";

interface PeertubeHost {
  host: string;
  offline?: boolean;
}

/**
 * Minimal PeerTube helper for rpc-ex feed enrichment: load swarm list once,
 * fetch video metadata by URL host.
 */
export class LocalNodePeertube {
  private hosts: PeertubeHost[] = [];
  private loading: Promise<void> | null = null;
  private retryAfter = 0;
  private destroyed = false;
  private readonly controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly videoCache = new Map<string, { at: number; data: unknown }>();
  private readonly fetchImpl: typeof fetch;

  constructor(opts?: { fetchImpl?: typeof fetch }) {
    this.fetchImpl = opts?.fetchImpl ?? fetch;
  }

  private fetchJson(
    url: string,
    timeoutMs: number = LOCAL_NODE_CONSTANTS.PEERTUBE_VIDEO_HTTP_TIMEOUT_MS,
  ): Promise<unknown> {
    return withRequestDeadline(timeoutMs, async (request) => {
      const res = await this.fetchImpl(url, { method: "GET", signal: request?.signal });
      if (!res.ok) {
        discardResponse(res, request);
        throw new Error(`HTTP ${res.status}`);
      }
      return res.json();
    }, this.controller?.signal);
  }

  async ensureList(): Promise<void> {
    if (this.destroyed || this.hosts.length || Date.now() < this.retryAfter) return;
    if (!this.loading) {
      this.loading = this.loadList().finally(() => {
        this.loading = null;
        if (!this.hosts.length) this.retryAfter = Date.now() + LOCAL_NODE_CONSTANTS.RETRY_COOLDOWN_MS;
      });
    }
    await this.loading;
  }

  private async loadList(): Promise<void> {
    try {
      const json = (await this.fetchJson(LOCAL_NODE_CONSTANTS.PEERTUBE_LIST_URL)) as {
        swarms?: Record<string, { list?: Array<string | { host: string }> }>;
        archive?: Record<string, { host?: string }>;
      };
      const hosts: PeertubeHost[] = [];
      const seen = new Set<string>();
      const push = (host: string | undefined) => {
        if (typeof host !== "string" || !host || seen.has(host)) return;
        seen.add(host);
        hosts.push({ host });
      };
      for (const swarm of Object.values(json.swarms ?? {})) {
        for (const item of swarm.list ?? []) {
          push(typeof item === "string" ? item : item?.host);
        }
      }
      for (const arch of Object.values(json.archive ?? {})) {
        push(arch?.host);
      }
      if (!this.destroyed) this.hosts = hosts;
    } catch {
      /* offline — leave empty trust list */
    }
  }

  getSwarms(): PeertubeHost[][] {
    return this.hosts.length ? [this.hosts] : [];
  }

  getArchivedHosts(): PeertubeHost[] {
    return [];
  }

  private async video(url: string, timeoutMs: number): Promise<unknown> {
    const cached = this.videoCache.get(url);
    if (cached && Date.now() - cached.at < LOCAL_NODE_CONSTANTS.PEERTUBE_VIDEO_CACHE_TTL_MS) {
      return cached.data;
    }
    const active = this.pending.get(url);
    if (active) return active;
    // Enrichment is optional. Do not build an unbounded queue behind a slow host.
    if (this.destroyed || this.pending.size >= LOCAL_NODE_CONSTANTS.PEERTUBE_MAX_PARALLEL) return;
    const run = this.fetchJson(url, timeoutMs).then((data) => {
      if (this.destroyed) return;
      this.videoCache.delete(url);
      if (this.videoCache.size >= LOCAL_NODE_CONSTANTS.CACHE_MAX_ENTRIES) {
        const first = this.videoCache.keys().next().value;
        if (first) this.videoCache.delete(first);
      }
      this.videoCache.set(url, { at: Date.now(), data });
      return data;
    }).finally(() => this.pending.delete(url));
    this.pending.set(url, run);
    return run;
  }

  async fetchVideosByUrls(urls: string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    if (!urls.length || this.destroyed) return out;
    await this.ensureList();
    const trust = new Set(this.hosts.map((h) => h.host.toLowerCase()));
    if (!trust.size) return out;
    const queue = new Set(urls).values();
    const deadline = Date.now() + LOCAL_NODE_CONSTANTS.PEERTUBE_VIDEO_HTTP_TIMEOUT_MS;
    const worker = async (): Promise<void> => {
      while (!this.destroyed) {
        const { value: url, done } = queue.next();
        const remaining = deadline - Date.now();
        if (done || remaining <= 0) return;
        try {
          const parsed = new URL(url);
          if (!/^https?:$/.test(parsed.protocol) || !trust.has(parsed.host)) continue;
          const data = await this.video(url, remaining);
          if (data !== undefined) out[url] = data;
        } catch {
          /* enrichment is best-effort */
        }
      }
    };
    const length = Math.min(urls.length, LOCAL_NODE_CONSTANTS.PEERTUBE_MAX_PARALLEL);
    await Promise.all(Array.from({ length }, worker));
    return out;
  }

  destroy(): void {
    this.destroyed = true;
    this.controller?.abort();
    this.pending.clear();
    this.videoCache.clear();
    this.hosts = [];
  }
}
