import { LOCAL_NODE_CONSTANTS } from "./constants";
import type { SeedMeta } from "./types";

const STORAGE_KEY = "forta-chat:localnode-catalog-v1";

export interface CatalogDoc extends SeedMeta {
  key: string;
}

export class LocalNodeCatalogStore {
  private memory: CatalogDoc[] = [];
  private readonly persist: boolean;

  constructor(opts?: { persist?: boolean; memoryOnly?: boolean }) {
    this.persist = opts?.memoryOnly === true ? false : opts?.persist !== false;
    if (this.persist) this.reloadFromStorage();
  }

  private reloadFromStorage(): void {
    try {
      if (typeof localStorage === "undefined") return;
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as CatalogDoc[];
      if (!Array.isArray(parsed)) return;
      // Seeds come from the bundled list. Drop legacy seed duplicates on upgrade.
      this.memory = parsed
        .filter((d) => d?.key && d?.host && d.peer)
        .slice(-LOCAL_NODE_CONSTANTS.STORE_RELOAD_LIMIT);
      if (this.memory.length !== parsed.length) this.flush();
    } catch {
      this.memory = [];
    }
  }

  private flush(): void {
    if (!this.persist) return;
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.memory));
    } catch {
      /* quota / private mode */
    }
  }

  async open(): Promise<void> {
    if (this.persist) this.reloadFromStorage();
  }

  async close(): Promise<void> {
    this.flush();
  }

  async list(limit?: number): Promise<CatalogDoc[]> {
    const all = [...this.memory];
    if (limit == null || limit >= all.length) return all;
    return all.slice(0, limit);
  }

  async upsertMany(docs: CatalogDoc[]): Promise<void> {
    for (const doc of docs) {
      if (!doc?.key || !doc.host) continue;
      const idx = this.memory.findIndex((d) => d.key === doc.key);
      if (idx >= 0) this.memory[idx] = { ...this.memory[idx], ...doc };
      else this.memory.push(doc);
    }
    this.memory = this.memory.slice(-LOCAL_NODE_CONSTANTS.STORE_RELOAD_LIMIT);
    this.flush();
  }

  async removeKeys(keys: string[]): Promise<void> {
    const drop = new Set(keys);
    this.memory = this.memory.filter((d) => !drop.has(d.key));
    this.flush();
  }

  async clear(): Promise<void> {
    this.memory = [];
    this.flush();
  }
}
