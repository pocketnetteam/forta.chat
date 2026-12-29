import { pathForRpcMethod } from "./allowlist";
import { LocalNodeCache } from "./cache";
import { LocalNodeCatalogStore } from "./catalog-store";
import { LOCAL_NODE_CONSTANTS } from "./constants";
import { LocalNode } from "./node";
import { getTrustSeeds } from "./seeds";
import {
  buildJsonRpcBody,
  buildPostUrl,
  buildPublicUrl,
  localNodeRequest,
  resolveDefaultTls,
} from "./transport";
import type { SeedMeta, TransportError } from "./types";

function unwrapJsonRpc(body: unknown): unknown {
  if (!body || typeof body !== "object") return body;
  const obj = body as Record<string, unknown>;
  if (obj.error != null) {
    const err = obj.error;
    if (err && typeof err === "object") {
      const e = err as { code?: number; message?: string };
      throw { code: e.code ?? -1, message: e.message ?? "rpcerror" };
    }
    throw { code: -1, message: String(err) };
  }
  if ("result" in obj) return obj.result;
  if ("data" in obj) return obj.data;
  return body;
}

function mapTransportError(err: unknown): { code: number; message: string } {
  if (err && typeof err === "object" && "code" in err) {
    const e = err as TransportError;
    return { code: typeof e.code === "number" ? e.code : 0, message: e.message || "error" };
  }
  return { code: 0, message: err instanceof Error ? err.message : String(err) };
}

export class LocalNodeManager {
  nodes: LocalNode[] = [];
  nodesmap: Record<string, LocalNode> = {};
  bestnode = "";
  readonly cache: LocalNodeCache;
  private initPromise: Promise<void> | null = null;
  private discovery: Promise<number> | null = null;
  private nextDiscovery = 0;
  private retryAfter = 0;
  private cursor = 0;
  private generation = 0;
  private controller?: AbortController;
  private readonly waiters = new Map<number, {
    promise: Promise<boolean>;
    finish: (ready: boolean) => void;
  }>();
  private rpcId = 1;
  private readonly tls: boolean;
  private readonly store: LocalNodeCatalogStore;
  private readonly now: () => number;
  private lastTouch = 0;

  constructor(
    opts?: {
      tls?: boolean;
      store?: LocalNodeCatalogStore;
      now?: () => number;
    },
  ) {
    this.tls = resolveDefaultTls(opts?.tls);
    this.store = opts?.store ?? new LocalNodeCatalogStore();
    this.now = opts?.now ?? Date.now;
    this.cache = new LocalNodeCache({ now: this.now });
  }

  private addNode(meta: SeedMeta): LocalNode {
    const key = meta.key ?? `${meta.host}:${meta.port}`;
    const existing = this.nodesmap[key];
    if (existing) return existing;
    const node = new LocalNode({ ...meta, key }, { now: this.now });
    this.nodes.push(node);
    this.nodesmap[key] = node;
    return node;
  }

  canuseNodes(): LocalNode[] {
    return this.nodes.filter((n) => n.canuse && n.allowRpc);
  }

  selectbest(): LocalNode | null {
    const usable = this.canuseNodes();
    if (usable.length === 0) return null;
    let best = usable[0];
    let bestR = best.rating();
    for (let i = 1; i < usable.length; i++) {
      const r = usable[i].rating();
      if (r > bestR) {
        best = usable[i];
        bestR = r;
      }
    }
    this.bestnode = best.key;
    return best;
  }

  selectProbability(): LocalNode | null {
    const usable = this.canuseNodes().filter((n) => n.rating() > 0);
    if (usable.length === 0) return this.selectbest();
    const total = usable.reduce((s, n) => s + n.rating(), 0);
    if (total <= 0) return usable[0];
    let cursor = Math.random() * total;
    for (const n of usable) {
      cursor -= n.rating();
      if (cursor <= 0) return n;
    }
    return usable[usable.length - 1];
  }

  private async probeNode(node: LocalNode): Promise<boolean> {
    const generation = this.generation;
    try {
      const info = (await this.requestRpc(node, "getnodeinfo", [], {
        timeout: LOCAL_NODE_CONSTANTS.HEALTH_TIMEOUT_MS,
        probe: true,
      })) as Parameters<LocalNode["markFromNodeInfo"]>[0] & { bchain?: string };
      if (generation !== this.generation) return false;
      const height = Number(info?.lastblock?.height ?? info?.height);
      const chain = info?.chain ?? info?.bchain;
      if (
        !height || !Number.isSafeInteger(height) || height < 0 ||
        (chain && chain !== "main") ||
        LOCAL_NODE_CONSTANTS.BAD_NODE_VERSIONS.includes(info.version ?? "")
      ) return false;
      node.markFromNodeInfo({ ...info, height, chain });
      const key = this.cache.cacheKey("getnodeinfo", [], node.key);
      if (key) this.cache.set(key, info, "getnodeinfo");
      return true;
    } catch {
      return false;
    }
  }

  init(sample = false): Promise<void> {
    if (this.initPromise) return this.initPromise;
    if (this.isReady() || this.now() < this.retryAfter) return Promise.resolve();
    if (this.canuseNodes().length) this.suspend();
    const generation = this.generation;
    if (typeof AbortController !== "undefined") this.controller ??= new AbortController();
    this.initPromise = this.scan(generation, sample).finally(() => {
      if (generation !== this.generation) return;
      this.initPromise = null;
      const ready = this.selectbest() !== null;
      const timedOutSample = sample && !this.waiters.size;
      this.retryAfter = ready || timedOutSample ? 0 : this.now() + LOCAL_NODE_CONSTANTS.RETRY_COOLDOWN_MS;
      this.finishWaiters(ready);
    });
    return this.initPromise;
  }

  private async scan(generation: number, sample: boolean): Promise<void> {
    if (!this.nodes.length) {
      await this.store.open();
      const catalog = await this.store.list(LOCAL_NODE_CONSTANTS.STORE_RELOAD_LIMIT);
      if (generation !== this.generation) return;
      for (const seed of getTrustSeeds()) this.addNode(seed);
      for (const doc of catalog) {
        if (doc.allowRpc !== false && !LOCAL_NODE_CONSTANTS.BAD_NODE_VERSIONS.includes(doc.version ?? "")) {
          this.addNode(doc);
        }
      }
    }

    // One worker per desired healthy seed. A slow seed doesn't block the others.
    // On repeated outages rotate through a small sample instead of rescanning all.
    let remaining = this.retryAfter
      ? Math.min(this.nodes.length, LOCAL_NODE_CONSTANTS.INI_NODE_COUNT)
      : this.nodes.length;
    const worker = async (): Promise<void> => {
      while (generation === this.generation && remaining > 0) {
        remaining--;
        const node = this.nodes[this.cursor];
        this.cursor = (this.cursor + 1) % this.nodes.length;
        const ok = await this.probeNode(node);
        if (generation !== this.generation) return;
        // A boot-offer sample may have already expired. Only a longer-lived
        // caller (e.g. a real RPC) should keep searching past the first batch.
        if (sample && !this.waiters.size && !ok) return;
        if (ok) {
          this.bestnode ||= node.key;
          this.finishWaiters(true);
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: LOCAL_NODE_CONSTANTS.MIN_NODES_COUNT }, worker));
  }

  touch(): void {
    this.lastTouch = this.now();
  }

  suspend(): void {
    // Prefer a previously reachable route on the next handover. Preserve the
    // rotating cursor when no route has succeeded.
    const best = this.nodes.findIndex((node) => node.key === this.bestnode && node.canuse);
    if (best >= 0) this.cursor = best;
    this.generation++;
    this.controller?.abort();
    this.controller = undefined;
    this.initPromise = null;
    this.discovery = null;
    this.retryAfter = 0;
    this.bestnode = "";
    this.cache.clear();
    for (const node of this.nodes) node.canuse = false;
    this.finishWaiters(false);
  }

  async ensureActive(timeoutMs: number = LOCAL_NODE_CONSTANTS.WAIT_READY_MS): Promise<boolean> {
    if (this.isReady()) return true;
    if (!this.initPromise) {
      void this.init(timeoutMs < LOCAL_NODE_CONSTANTS.HEALTH_TIMEOUT_MS).catch(() => undefined);
    }
    return this.waitreadywithrating(timeoutMs);
  }

  isReady(): boolean {
    // Expire lazily without a periodic timer. Only network replies refresh the
    // timestamp, so repeated UI pings cannot keep a stale route alive forever.
    return this.now() - this.lastTouch < LOCAL_NODE_CONSTANTS.IDLE_SUSPEND_MS &&
      this.canuseNodes().length > 0;
  }

  private finishWaiters(ready: boolean): void {
    for (const waiter of this.waiters.values()) waiter.finish(ready);
  }

  waitreadywithrating(timeoutMs: number = LOCAL_NODE_CONSTANTS.WAIT_READY_MS): Promise<boolean> {
    if (this.isReady()) return Promise.resolve(true);
    if (!this.initPromise || timeoutMs <= 0) return Promise.resolve(false);
    const pending = this.waiters.get(timeoutMs);
    if (pending) return pending.promise;

    let finish!: (ready: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), timeoutMs);
      finish = (ready) => {
        clearTimeout(timer);
        this.waiters.delete(timeoutMs);
        resolve(ready);
      };
    });
    this.waiters.set(timeoutMs, { promise, finish });
    return promise;
  }

  async requestRpc(
    node: LocalNode,
    method: string,
    parameters: unknown[] = [],
    rpcOpts?: { probe?: boolean; timeout?: number; path?: "/public/" | "/post/" },
  ): Promise<unknown> {
    const path =
      rpcOpts?.path ??
      pathForRpcMethod(method) ??
      (method === "getnodeinfo" ? "/public/" : null);
    if (!path) {
      throw { code: -32601, message: "methodnotallowed" };
    }
    const port = this.tls ? node.sport : node.port;
    const url =
      path === "/post/"
        ? buildPostUrl(node.host, port, this.tls)
        : buildPublicUrl(node.host, port, this.tls);
    const generation = this.generation;
    const write = path === "/post/" || method === "sendcomment";
    const started = this.now();
    const params = Array.isArray(parameters) ? parameters : [parameters];
    const body = buildJsonRpcBody(method, params, this.rpcId++);

    let received = false;
    try {
      const raw = await localNodeRequest({
        url,
        method: "POST",
        body,
        probe: rpcOpts?.probe,
        signal: write ? undefined : this.controller?.signal,
        timeout: rpcOpts?.timeout ?? LOCAL_NODE_CONSTANTS.DEFAULT_RPC_TIMEOUT_MS,
      });
      if (generation !== this.generation) {
        if (write) return unwrapJsonRpc(raw);
        throw { code: -1, message: "cancelled" };
      }
      received = true;
      this.touch();
      node.recordTransport(true);
      const result = unwrapJsonRpc(raw);
      node.recordRpcResult({
        success: true,
        code: 200,
        time: Math.max(0, this.now() - started),
        method,
      });
      return result;
    } catch (err) {
      if (generation !== this.generation) throw { code: -1, message: "cancelled" };
      const mapped = mapTransportError(err);
      if (!received && (mapped.code === 0 || mapped.code === 408 || mapped.code >= 500)) {
        node.recordTransport(false);
        if (!node.canuse && this.bestnode === node.key) this.bestnode = "";
      }
      node.recordRpcResult({
        success: false,
        code: mapped.code || 408,
        time: Math.max(0, this.now() - started),
        method,
      });
      throw mapped;
    }
  }

  /**
   * Lightweight peer discovery via getpeerinfo on one canuse node.
   */
  discoverPeers(): Promise<number> {
    if (this.discovery) return this.discovery;
    if (this.now() < this.nextDiscovery || !this.isReady()) return Promise.resolve(0);
    const source = this.selectbest();
    if (!source) return Promise.resolve(0);
    const generation = this.generation;
    this.nextDiscovery = this.now() + LOCAL_NODE_CONSTANTS.PEERNODES_CHECK_MS;
    this.discovery = this.discoverFrom(source, generation).catch(() => 0).finally(() => {
      if (generation === this.generation) this.discovery = null;
    });
    return this.discovery;
  }

  private async discoverFrom(source: LocalNode, generation: number): Promise<number> {
    const capacity = LOCAL_NODE_CONSTANTS.STORE_RELOAD_LIMIT - this.nodes.filter((n) => n.peer).length;
    if (capacity <= 0) return 0;
    const peers = await this.requestRpc(source, "getpeerinfo", []);
    if (!Array.isArray(peers)) return 0;
    const added: LocalNode[] = [];
    const seen = new Set<string>();
    for (const entry of peers) {
      if (generation !== this.generation) return 0;
      const addr: unknown = entry?.addr;
      if (typeof addr !== "string" || !/^[\w.-]+(:\d+)?$/.test(addr)) continue;
      const host = addr.split(":")[0];
      const key = `${host}:${LOCAL_NODE_CONSTANTS.WEB_PORT}`;
      if (host.endsWith(".i2p") || this.nodesmap[key] || seen.has(key)) continue;
      seen.add(key);
      const node = new LocalNode({
        host,
        port: LOCAL_NODE_CONSTANTS.WEB_PORT,
        sport: LOCAL_NODE_CONSTANTS.SECURE_WEB_PORT,
        ws: LOCAL_NODE_CONSTANTS.WS_PORT,
        sws: LOCAL_NODE_CONSTANTS.SECURE_WS_PORT,
        name: host,
        peer: true,
        addedby: source.key,
      }, { now: this.now });
      const ok = await this.probeNode(node);
      if (generation !== this.generation) return 0;
      if (ok) {
        this.nodes.push(node);
        this.nodesmap[key] = node;
        added.push(node);
      }
      if (added.length >= capacity || seen.size >= LOCAL_NODE_CONSTANTS.DISCOVERY_PEER_ASK_BATCH) break;
    }
    if (added.length) await this.store.upsertMany(added.map((node) => node.export()));
    return added.length;
  }

  async destroy(): Promise<void> {
    this.suspend();
    this.nodes = [];
    this.nodesmap = {};
    this.cursor = 0;
    this.nextDiscovery = 0;
    await this.store.close();
  }
}
