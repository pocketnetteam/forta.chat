/**
 * What the network says about a signed payment.
 *
 * Sending the same bytes again is harmless: their transaction ID is fixed, and
 * the chain takes them only once. What has to be right is the reading of the
 * answers: "refused" only when a node said so, and never as a proof that an
 * earlier attempt without an answer came to nothing.
 */
import { callGatewayOnce, gatewayCandidates, type GatewayAnswer } from "@/shared/lib/pocketnet/gateway-call";
import { coinId, type UTXO } from "./utxo";

const BROADCAST_TIMEOUT_MS = 20_000;
const LOOKUP_TIMEOUT_MS = 10_000;
const MAX_GATEWAYS = 3;

/** Codes with which a node (RPC error codes of PocketNet Core) turns a
 *  transaction down. Everything else, such as a time-out (408), an overload
 *  (429) or a node that is starting (-28), leaves open what became of it. */
const REFUSAL_CODES = new Set([-3, -8, -22, -25, -26, 261]);
/** "Invalid address": the node does not know the coins yet, it lags behind. */
const NODE_IS_BEHIND = -32602;
/** The checks of the social layer have small positive numbers. */
const MAX_SOCIAL_CODE = 199;
const ALREADY_IN_CHAIN = -27;

export interface Refusal {
  outcome: "refused";
  /** `spent`: a confirmed transaction has used the coins, which can be ours.
   *  `conflict`: one that waits for its block is using them, same remark. */
  kind: "spent" | "conflict" | "other";
  reason: string;
  /** A node asked before this one gave no answer and may have taken it. */
  afterSilence: boolean;
  gateway: string;
  node?: string;
}

export type BroadcastResult = { outcome: "accepted" } | { outcome: "silent" } | Refusal;

function readReply(answer: GatewayAnswer, txId: string): "accepted" | "silent" | "behind" | Refusal["kind"] {
  if (answer.kind === "none") return "silent";
  if (answer.kind === "data") return answer.data === txId ? "accepted" : "silent";
  const { code, message } = answer;
  if (code === ALREADY_IN_CHAIN || /already in block chain|txn-already-(known|in-mempool)/i.test(message)) return "accepted";
  if (code === NODE_IS_BEHIND) return "behind";
  if (!REFUSAL_CODES.has(code) && !(code > 0 && code <= MAX_SOCIAL_CODE)) return "silent";
  if (/missingorspent|missing inputs/i.test(message)) return "spent";
  return /txn-mempool-conflict/i.test(message) ? "conflict" : "other";
}

/** Sends the transaction to one gateway after the other until a node has decided. */
export async function broadcastTransaction(hex: string, txId: string): Promise<BroadcastResult> {
  const gateways = gatewayCandidates().slice(0, MAX_GATEWAYS);
  if (gateways.length === 1) gateways.push(gateways[0]);
  let afterSilence = false;
  let behind: Refusal | null = null;
  for (const gateway of gateways) {
    const answer = await callGatewayOnce(gateway, { method: "sendrawtransaction", parameters: [hex] }, BROADCAST_TIMEOUT_MS);
    const reply = readReply(answer, txId);
    if (reply === "accepted") return { outcome: "accepted" };
    if (reply === "silent" || answer.kind !== "error") {
      afterSilence = true;
      continue;
    }
    const refusal = { outcome: "refused", reason: answer.message, afterSilence, gateway, node: answer.node } as const;
    if (reply !== "behind") return { ...refusal, kind: reply };
    behind = { ...refusal, kind: "other" };
  }
  return behind && !afterSilence ? behind : { outcome: "silent" };
}

/** The transactions among `txIds` that a node has: ID -> is it in a block. */
async function lookUp(gateway: string, txIds: string[], node?: string): Promise<{ known: Map<string, boolean>; node?: string } | null> {
  // Not `getrawtransaction`: the gateway caches "not found" for minutes.
  const answer = await callGatewayOnce(gateway, { method: "gettransactions", parameters: [txIds], node }, LOOKUP_TIMEOUT_MS);
  if (answer.kind !== "data" || !Array.isArray(answer.data)) return null;
  const known = new Map<string, boolean>();
  for (const row of answer.data as ({ txid?: unknown; height?: unknown } | null)[]) {
    if (typeof row?.txid === "string") known.set(row.txid, typeof row.height === "number");
  }
  return { known, node: answer.node };
}

/**
 * Asks several gateways which of these transactions the network has. `unknown`:
 * whoever answered has none. After a refusal only a block counts (`inBlock`): a
 * node also keeps a transaction that it turned down for lack of space.
 */
export async function findTransaction(txIds: string[], inBlock: boolean): Promise<{ txId: string } | "unknown" | "silent"> {
  const answers = await Promise.all(gatewayCandidates().slice(0, MAX_GATEWAYS).map((gateway) => lookUp(gateway, txIds)));
  const known = answers.flatMap((answer) => (answer ? [answer.known] : []));
  if (known.length === 0) return "silent";
  const txId = txIds.find((id) => known.some((k) => k.get(id)))
    ?? txIds.find((id) => !inBlock && known.some((k) => k.has(id)));
  return txId ? { txId } : "unknown";
}

/**
 * What became of a coin that one of our transactions wants to spend, according
 * to the node that has just said "inputs spent". That can mean that ours has
 * been confirmed (then its ID is returned) as well as that another transaction
 * was faster (`taken`). `unclear`: this node does not answer, or cannot know.
 */
export async function traceCoin(
  coin: UTXO,
  account: string,
  txIds: string[],
  { gateway, node }: Refusal,
): Promise<{ txId: string } | "taken" | "free" | "unclear"> {
  // First the coin, then who has spent it. The other way round, our own payment
  // could arrive between the two answers and look like somebody else's.
  const coins = await callGatewayOnce(gateway, { method: "txunspent", parameters: [[account], 1, 9999999], node }, LOOKUP_TIMEOUT_MS);
  if (!node || coins.kind !== "data" || coins.node !== node || !Array.isArray(coins.data)) return "unclear";
  const transactions = await lookUp(gateway, [...txIds, coin.txid], node);
  if (transactions?.node !== node) return "unclear";
  const own = txIds.find((id) => transactions.known.has(id));
  if (own) return transactions.known.get(own) ? { txId: own } : "unclear";
  if (!transactions.known.get(coin.txid)) return "unclear"; // it does not know the coin itself
  return (coins.data as UTXO[]).some((free) => coinId(free) === coinId(coin)) ? "free" : "taken";
}
