/**
 * A PocketNet in miniature for wallet tests: gateways with one node each, their
 * mempools and one chain. Shapes and texts of the answers are those of proxy16
 * and PocketNet Core. Nothing here is a real key, address, host or transaction.
 */
import { createHash } from "node:crypto";
import { vi } from "vitest";
import { configurePocketnetNodes, resetNodeFailover, setPocketnetRpcRouter } from "@/shared/lib/pocketnet";

export const SAT = 100_000_000;

interface Tx {
  txId: string;
  inputs: string[];
  outputs: [address: string, amountSat: number][];
}

/** The error of a node, as `sendrawtransaction` gives it. */
export interface NodeError {
  code: number;
  message: string;
}

export const MIN_FEE: NodeError = { code: -26, message: "min relay fee not met, 200 < 300" };
/** After this one the node goes on listing the transaction, without a block. */
export const MEMPOOL_FULL: NodeError = { code: -26, message: "mempool full" };

const idOf = (hex: string): string => createHash("sha256").update(hex).digest("hex");
const encode = (tx: Omit<Tx, "txId"> & { nTime: number }): string => Buffer.from(JSON.stringify(tx)).toString("hex");
const decode = (hex: string): Tx => ({ ...JSON.parse(Buffer.from(hex, "hex").toString()), txId: idOf(hex) });

/** Signs nothing: the "transaction" is its own JSON. */
class FakeTransactionBuilder {
  private inputs: string[] = [];
  private outputs: Tx["outputs"] = [];
  addInput(txid: string, vout: number): void { this.inputs.push(`${txid}:${vout}`); }
  addOutput(address: string, amountSat: number): void { this.outputs.push([address, amountSat]); }
  sign(): void {}
  build() {
    const hex = encode({ inputs: this.inputs, outputs: this.outputs, nTime: Math.floor(Date.now() / 1000) });
    return { toHex: () => hex, virtualSize: () => 80 + 150 * this.inputs.length, getId: () => idOf(hex) };
  }
}

export class SimNode {
  readonly url: string;
  readonly key: string;
  readonly mempool = new Map<string, Tx>();
  /** `down`: requests do not arrive. `mute`: they do, but the answers get lost. */
  line: "ok" | "down" | "mute" = "ok";
  /** So many answers get lost before the line is "ok" again. */
  answersToLose = 0;
  /** Turns every new transaction down with this. */
  refusal: NodeError | null = null;
  readonly listed = new Set<string>();
  /** Blocks it has; behind the chain when it lags. */
  height = 1;
  constructor(index: number) {
    this.url = `https://gateway${index}.test:8899`;
    this.key = `node${index}.test:38081`;
  }
}

/** The wallet keeps its SDK instance, so this one belongs to no network. */
class FakeSdkApi {
  initIf = async (): Promise<void> => {};
  wait = { ready: async (): Promise<void> => {} };
  rpc = (method: string, parameters: unknown[]): Promise<unknown> => installed.sdkRpc(method, parameters);
}
let installed: SimulatedNetwork;

export class SimulatedNetwork {
  readonly nodes: SimNode[];
  /** Blocks; the first one hands out the coins. */
  readonly chain: Tx[][] = [[]];
  /** Every transaction that was sent to a gateway, in order. */
  readonly broadcasts: { txId: string; hex: string; gateway: number }[] = [];
  /** The signed transactions that a node has taken at some time, and may still have. */
  readonly taken = new Set<string>();
  /** Do nodes hand transactions on to each other? */
  isConnected = true;
  /** The node that the SDK asks for coins and fees. */
  sdkNode: SimNode;

  constructor(gateways = 2) {
    this.nodes = Array.from({ length: gateways }, (_, i) => new SimNode(i));
    this.sdkNode = this.nodes[0];
  }

  /** Coins of `address`, in PKOIN, each from a transaction of its own. */
  fund(address: string, ...amounts: number[]): string[] {
    return amounts.map((amount) => {
      const tx = decode(encode({ inputs: [], outputs: [[address, amount * SAT]], nTime: this.chain[0].length }));
      this.chain[0].push(tx);
      return `${tx.txId}:0`;
    });
  }

  private confirmed(node: SimNode): Map<string, { tx: Tx; height: number }> {
    return new Map(this.chain.slice(0, node.height).flatMap((block, height) =>
      block.map((tx) => [tx.txId, { tx, height: height + 1 }] as const)));
  }

  private spentIn(txs: Iterable<Tx>): Set<string> {
    return new Set([...txs].flatMap((tx) => tx.inputs));
  }

  unspent(node: SimNode, address: string) {
    const chain = [...this.confirmed(node).values()].map(({ tx }) => tx);
    const spent = this.spentIn([...chain, ...node.mempool.values()]);
    return chain.flatMap((tx) => tx.outputs.flatMap(([owner, amountSat], vout) =>
      (owner !== address || spent.has(`${tx.txId}:${vout}`) ? [] : [{
        txid: tx.txId, vout, address, amount: amountSat / SAT, amountSat, scriptPubKey: "76a9", confirmations: 1,
      }])));
  }

  /** `sendrawtransaction` of one node. */
  private accept(node: SimNode, tx: Tx): string {
    const chain = this.confirmed(node);
    const spent = this.spentIn([...chain.values()].map((c) => c.tx));
    if (node.mempool.has(tx.txId)) return tx.txId;
    if (chain.has(tx.txId) && tx.outputs.some((_, vout) => !spent.has(`${tx.txId}:${vout}`))) {
      throw { code: -27, message: "transaction already in block chain" };
    }
    if (!chain.has(tx.inputs[0].split(":")[0])) throw { code: -32602, message: "Invalid address" };
    if (tx.inputs.some((coin) => this.spentIn(node.mempool.values()).has(coin))) {
      throw { code: -26, message: "txn-mempool-conflict" };
    }
    if (tx.inputs.some((coin) => spent.has(coin) || !chain.has(coin.split(":")[0]))) {
      throw { code: -26, message: "bad-txns-inputs-missingorspent" };
    }
    if (node.refusal === MEMPOOL_FULL) node.listed.add(tx.txId);
    if (node.refusal) throw node.refusal;
    node.mempool.set(tx.txId, tx);
    return tx.txId;
  }

  /** Another wallet with the same key, or the SDK, spends these coins. */
  spendElsewhere(coins: string[], to = "PElse", at: SimNode = this.nodes[0]): void {
    this.submit(at, decode(encode({ inputs: coins, outputs: [[to, 1]], nTime: 1 })));
  }

  private submit(node: SimNode, tx: Tx): string {
    const txId = this.accept(node, tx);
    for (const other of this.isConnected ? this.nodes : []) {
      if (other === node) continue;
      try { this.accept(other, tx); } catch { /* it keeps what it has */ }
    }
    return txId;
  }

  /** A block with whatever the nodes have, first come first served. A node that
   *  `lags` does not get it, nor any of the earlier ones it has missed. */
  mine(lags?: SimNode): void {
    const block: Tx[] = [];
    for (const node of this.nodes) {
      for (const tx of node.mempool.values()) {
        const taken = this.spentIn([...this.chain.flat(), ...block]);
        if (!tx.inputs.some((coin) => taken.has(coin))) block.push(tx);
      }
    }
    this.chain.push(block);
    const spent = this.spentIn(this.chain.flat());
    for (const node of this.nodes) {
      if (node === lags) continue;
      node.height = this.chain.length;
      for (const tx of [...node.mempool.values()]) {
        if (tx.inputs.some((coin) => spent.has(coin))) node.mempool.delete(tx.txId);
      }
    }
  }

  /** What the chain has paid to an address, one entry per transaction. */
  paidTo(address: string): number[] {
    return this.chain.slice(1).flat().flatMap((tx) =>
      tx.outputs.filter(([owner]) => owner === address).map(([, amountSat]) => amountSat / SAT));
  }

  private answer(node: SimNode, method: string, parameters: unknown[]): unknown {
    if (method === "txunspent") return this.unspent(node, (parameters[0] as string[])[0]);
    if (method === "sendrawtransaction") {
      const txId = this.submit(node, decode(parameters[0] as string));
      this.taken.add(parameters[0] as string);
      return txId;
    }
    if (method !== "gettransactions") throw { code: -32601, message: "Method not found" };
    const chain = this.confirmed(node);
    return (parameters[0] as string[]).flatMap((txid) => {
      const height = chain.get(txid)?.height;
      return height || node.mempool.has(txid) || node.listed.has(txid) ? [{ txid, type: 1, ...(height ? { height } : {}) }] : [];
    });
  }

  private readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const gateway = this.nodes.findIndex((n) => url.startsWith(`${n.url}/rpc/`));
    const node = this.nodes[gateway];
    if (!node) throw new Error(`unexpected request: ${url}`);
    const { method, parameters } = JSON.parse(String(init?.body)) as { method: string; parameters: unknown[] };
    if (method === "sendrawtransaction") {
      const hex = parameters[0] as string;
      this.broadcasts.push({ txId: idOf(hex), hex, gateway });
    }
    if (node.line === "down") throw new TypeError("Failed to fetch");
    let status = 200;
    let json: unknown;
    try {
      json = { result: "success", data: this.answer(node, method, parameters), node: node.key, time: {} };
    } catch (error) {
      status = 500;
      json = { error: { error, code: (error as NodeError).code, node: { key: node.key } }, code: status };
    }
    if (node.line === "mute" || node.answersToLose > 0) {
      node.answersToLose = Math.max(0, node.answersToLose - 1);
      throw new TypeError("Failed to fetch");
    }
    return { ok: status === 200, status, json: async () => json } as Response;
  };

  /** Puts itself in the place of the gateways and of the SDK. */
  install(): void {
    installed = this;
    configurePocketnetNodes(this.nodes.map((n) => n.url));
    setPocketnetRpcRouter(null);
    resetNodeFailover();
    vi.stubGlobal("fetch", this.fetch);
    vi.stubGlobal("bitcoin", { TransactionBuilder: FakeTransactionBuilder });
    vi.stubGlobal("Api", FakeSdkApi);
  }

  readonly sdkRpc = async (method: string, parameters: unknown[]): Promise<unknown> => {
    if (method === "estimatesmartfee") return { feerate: 0.00001 };
    const coins = this.unspent(this.sdkNode, [parameters[0]].flat()[0] as string);
    if (method === "txunspent") return coins;
    if (method === "getaddressinfo") return { balance: coins.reduce((sum, c) => sum + c.amount, 0) };
    throw new Error(`the SDK must not be asked for ${method}`);
  };

  setLines(line: SimNode["line"]): void {
    for (const node of this.nodes) node.line = line;
  }

  /** Somebody else hands a transaction in at this node. */
  bring(hex: string, node: SimNode = this.nodes[0]): void {
    this.submit(node, decode(hex));
  }

  clearMempools(): void {
    for (const node of this.nodes) node.mempool.clear();
  }
}
