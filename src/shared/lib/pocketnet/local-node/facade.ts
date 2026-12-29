import { onConnectivityChange, useConnectivity } from "@/shared/lib/connectivity";
import { isRpcAllowed } from "./allowlist";
import { LocalNodeCatalogStore } from "./catalog-store";
import { LOCAL_NODE_CONSTANTS } from "./constants";
import { LocalNodeManager } from "./manager";
import { LocalNodePeertube } from "./peertube";
import { hasRpcScenario, runFeedScenario } from "./rpc-scenarios";
import type { LocalNode } from "./node";

export interface LocalNodeRpcOptions {
  node?: string;
  ex?: boolean;
  updateRPCCache?: boolean;
  timeout?: number;
}

/**
 * Client-side Local Node Proxy facade — demand-driven init, allowlisted RPC,
 * slim cache, optional rpc-ex feed enrichment.
 */
export class LocalNodeProxy {
  private manager: LocalNodeManager | null = null;
  private unsubscribe?: () => void;
  private peertube: LocalNodePeertube | null = null;
  private current: LocalNode | null = null;
  private readonly store: LocalNodeCatalogStore;
  private readonly tls?: boolean;

  constructor(opts?: { store?: LocalNodeCatalogStore; tls?: boolean }) {
    this.store = opts?.store ?? new LocalNodeCatalogStore();
    this.tls = opts?.tls;
  }

  private getManager(): LocalNodeManager {
    if (!this.manager) {
      this.manager = new LocalNodeManager({ store: this.store, tls: this.tls });
      this.unsubscribe = onConnectivityChange((change) => {
        if (change.connected && change.previousConnected && change.previousType === "unknown") return;
        this.manager?.suspend();
        this.current = null;
        this.peertube?.destroy();
        this.peertube = null;
      });
    }
    return this.manager;
  }

  private getPeertube(): LocalNodePeertube {
    if (!this.peertube) this.peertube = new LocalNodePeertube();
    return this.peertube;
  }

  async ensureActive(): Promise<void> {
    await this.ping();
  }

  /**
   * Kick init and return as soon as any seed is usable — do not wait for the
   * full probe batch (dead seeds can take HEALTH_TIMEOUT each via Promise.all).
   */
  async ping(timeoutMs: number = LOCAL_NODE_CONSTANTS.WAIT_READY_MS): Promise<boolean> {
    const manager = this.getManager();
    if (useConnectivity().isOnline.value === false) return false;
    return manager.ensureActive(timeoutMs);
  }

  private pickNode(opts: LocalNodeRpcOptions, manager: LocalNodeManager): LocalNode | null {
    if (opts.node && manager.nodesmap[opts.node]) {
      const n = manager.nodesmap[opts.node];
      if (n.canuse && n.allowRpc) return n;
    }
    if (this.current && this.current.canuse && this.current.allowRpc) {
      return this.current;
    }
    // Pin before dispatch so concurrent callers use the same per-node cache
    // even when the first getnodeinfo was served from a health probe.
    this.current = manager.selectProbability() ?? manager.selectbest();
    return this.current;
  }

  async rpc(
    method: string,
    parameters: unknown[] = [],
    rpcOptions: LocalNodeRpcOptions = {},
  ): Promise<unknown> {
    if (!isRpcAllowed(method)) {
      throw { code: -32601, message: "methodnotallowed" };
    }

    if (rpcOptions.ex === true && hasRpcScenario(method)) {
      const { ex: _ex, ...rest } = rpcOptions;
      return runFeedScenario(method, {
        parameters,
        options: rest,
        rpc: (m, p, o) => this.rpc(m, p, o as LocalNodeRpcOptions),
        peertube: this.getPeertube(),
      });
    }

    const manager = this.getManager();
    if (!(await this.ping()) || manager !== this.manager) {
      throw { code: -1, message: "nolocalnodes" };
    }
    const node = this.pickNode(rpcOptions, manager);
    if (!node) throw { code: -1, message: "nolocalnodes" };

    const dispatch = async (target: LocalNode): Promise<unknown> => {
      const key = manager.cache.cacheKey(method, parameters, target.key);
      return manager.cache.wrap(key, method, rpcOptions.updateRPCCache === true, async () => {
        const result = await manager.requestRpc(target, method, parameters, {
          timeout: rpcOptions.timeout,
        });
        if (manager === this.manager && target.canuse) this.current = target;
        return result;
      });
    };

    try {
      return await dispatch(node);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : 0;
      if (code === 408 || code === 429 || code === 521 || code === 0) {
        const alt = manager.canuseNodes().find((n) => n.key !== node.key);
        if (alt) return dispatch(alt);
      }
      throw err;
    }
  }

  /** Fire-and-forget peer discovery after first successful use. */
  async maybeDiscover(): Promise<void> {
    try {
      const manager = this.getManager();
      if (await this.ping() && manager === this.manager) await manager.discoverPeers();
    } catch {
      /* ignore */
    }
  }

  async destroy(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.peertube?.destroy();
    this.peertube = null;
    this.current = null;
    const manager = this.manager;
    this.manager = null;
    await manager?.destroy();
  }
}

let shared: LocalNodeProxy | null = null;

/** Process-wide singleton used by callPocketnetRpc. */
export function getSharedLocalNodeProxy(): LocalNodeProxy {
  if (!shared) shared = new LocalNodeProxy();
  return shared;
}

/** Test helper. */
export function resetSharedLocalNodeProxy(): void {
  const prev = shared;
  shared = null;
  void prev?.destroy();
}
