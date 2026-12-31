import { beforeEach, describe, expect, it, vi } from "vitest";

const { callGatewayOnce, gatewayCandidates } = vi.hoisted(() => ({
  callGatewayOnce: vi.fn(),
  gatewayCandidates: vi.fn(() => ["gw1", "gw2", "gw3", "gw4"]),
}));
vi.mock("@/shared/lib/pocketnet/gateway-call", () => ({ callGatewayOnce, gatewayCandidates }));

import { broadcastTransaction, findTransaction, traceCoin, type Refusal } from "../payment-network";
import type { UTXO } from "../utxo";

const TX = "ab".repeat(32);
const ORIGIN = "cd".repeat(32);
const NODE = "1.2.3.4:38081";
const data = (value: unknown, node: string | undefined = NODE) => ({ kind: "data", data: value, node });
const error = (code: number, message: string) => ({ kind: "error", code, message, node: NODE });
const none = { kind: "none" };
/** The answers of the gateways, one after the other. */
const answers = (...list: unknown[]) => { for (const a of list) callGatewayOnce.mockResolvedValueOnce(a); };
const row = (txid: string, height?: number) => ({ txid, type: 1, ...(height ? { height } : {}) });

beforeEach(() => {
  callGatewayOnce.mockReset();
  gatewayCandidates.mockReturnValue(["gw1", "gw2", "gw3", "gw4"]);
});

describe("broadcastTransaction", () => {
  it.each([
    ["its own transaction ID", data(TX)],
    ["that it is in a block (-27)", error(-27, "transaction already in block chain")],
    ["that it is in a block (other text)", error(-25, "Transaction already in block chain")],
    ["that it has it (older nodes)", error(-26, "18: txn-already-in-mempool")],
    ["that it knows it", error(-26, "txn-already-known")],
  ])("takes %s for a success", async (_case, answer) => {
    answers(answer);
    expect(await broadcastTransaction("hex", TX)).toEqual({ outcome: "accepted" });
    expect(callGatewayOnce).toHaveBeenCalledTimes(1);
    expect(callGatewayOnce).toHaveBeenCalledWith("gw1", { method: "sendrawtransaction", parameters: ["hex"] }, expect.any(Number));
  });

  it.each([
    ["no answer", none],
    ["a time-out of the node", error(408, "timeout")],
    ["an overloaded node", error(429, "Bitcoin JSON-RPC: Work queue depth exceeded")],
    ["a node that is starting", error(-28, "Loading block index…")],
    ["a gateway without nodes", error(502, "node")],
    ["the gateway's rate limit", error(500, "iplimiter")],
    ["an internal error", error(-32603, "Internal error")],
    ["an unknown error", error(-1, "?")],
    ["another transaction ID", data("ef".repeat(32))],
    ["an empty answer", data({})],
  ])("does not take %s for an answer, and sends the same bytes to the next gateway", async (_case, answer) => {
    answers(answer, answer, answer);
    expect(await broadcastTransaction("hex", TX)).toEqual({ outcome: "silent" });
    expect(callGatewayOnce.mock.calls.map(([gateway, { parameters }]) => [gateway, parameters])).toEqual([
      ["gw1", ["hex"]], ["gw2", ["hex"]], ["gw3", ["hex"]],
    ]);
  });

  it.each([
    ["spent", error(-26, "bad-txns-inputs-missingorspent")],
    ["spent", error(-25, "Missing inputs")],
    ["conflict", error(-26, "18: txn-mempool-conflict")],
    ["other", error(-26, "min relay fee not met, 200 < 300")],
    ["other", error(-26, "mempool full")],
    ["other", error(-22, "TX decode failed")],
    ["other", error(261, "bad-txns-premature-spend-of-coinbase")],
    ["other", error(14, "Failed SocialConsensusHelper::Validate")],
  ])("reports a refusal (%s) and asks nobody else", async (kind, answer) => {
    answers(answer);
    expect(await broadcastTransaction("hex", TX)).toEqual({
      outcome: "refused", kind, reason: answer.message, afterSilence: false, gateway: "gw1", node: NODE,
    });
    expect(callGatewayOnce).toHaveBeenCalledTimes(1);
  });

  it("says when somebody else was silent before the refusal", async () => {
    answers(none, error(-26, "min relay fee not met"));
    expect(await broadcastTransaction("hex", TX)).toMatchObject({ outcome: "refused", afterSilence: true, gateway: "gw2" });
  });

  it("goes past a node that does not know the coins yet", async () => {
    answers(error(-32602, "Invalid address"), data(TX));
    expect(await broadcastTransaction("hex", TX)).toEqual({ outcome: "accepted" });
    answers(error(-32602, "Invalid address"), none, error(-32602, "Invalid address"));
    expect(await broadcastTransaction("hex", TX)).toEqual({ outcome: "silent" });
    callGatewayOnce.mockResolvedValue(error(-32602, "Invalid address"));
    expect(await broadcastTransaction("hex", TX)).toMatchObject({ outcome: "refused", kind: "other", afterSilence: false });
  });

  it("tries an only gateway twice", async () => {
    gatewayCandidates.mockReturnValue(["gw1"]);
    answers(none, data(TX));
    expect(await broadcastTransaction("hex", TX)).toEqual({ outcome: "accepted" });
  });
});

describe("findTransaction", () => {
  const OLD = "01".repeat(32);

  it("finds what any gateway knows, a transaction in a block before others", async () => {
    answers(data([]), data([row(TX), row(OLD, 5)]), none);
    expect(await findTransaction([TX, OLD], false)).toEqual({ txId: OLD });
    expect(callGatewayOnce).toHaveBeenCalledWith("gw1", { method: "gettransactions", parameters: [[TX, OLD]], node: undefined }, expect.any(Number));
  });

  it("counts only blocks after a refusal", async () => {
    answers(data([row(TX)]), data([row(TX)]), data([]));
    expect(await findTransaction([TX], true)).toBe("unknown");
    answers(data([row(TX)]), data([]), data([]));
    expect(await findTransaction([TX], false)).toEqual({ txId: TX });
  });

  it("tells nodes that do not know it from nodes that do not answer", async () => {
    answers(none, data([]), error(408, "timeout"));
    expect(await findTransaction([TX], false)).toBe("unknown");
    answers(none, data({}), error(408, "timeout"));
    expect(await findTransaction([TX], false)).toBe("silent");
  });
});

describe("traceCoin", () => {
  const coin = { txid: ORIGIN, vout: 1 } as UTXO;
  const refusal = (node?: string): Refusal =>
    ({ outcome: "refused", kind: "spent", reason: "bad-txns-inputs-missingorspent", afterSilence: false, gateway: "gw2", node });
  const trace = (node: string | undefined = NODE) => traceCoin(coin, "PMe", [TX], refusal(node));

  it("asks the node that refused, for the coins first and then for the transactions", async () => {
    answers(data([]), data([row(ORIGIN, 7)]));
    expect(await trace()).toBe("taken");
    expect(callGatewayOnce.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["gw2", { method: "txunspent", parameters: [["PMe"], 1, 9999999], node: NODE }],
      ["gw2", { method: "gettransactions", parameters: [[TX, ORIGIN]], node: NODE }],
    ]);
  });

  it.each([
    ["ours is in a block", [data([]), data([row(TX, 9), row(ORIGIN, 7)])], { txId: TX }],
    ["the coin is still there", [data([{ txid: ORIGIN, vout: 0 }, coin]), data([row(ORIGIN, 7)])], "free"],
    ["ours waits for a block", [data([]), data([row(TX), row(ORIGIN, 7)])], "unclear"],
    ["the node does not know where the coin comes from", [data([]), data([])], "unclear"],
    ["the origin of the coin is not in a block there", [data([]), data([row(ORIGIN)])], "unclear"],
    ["another node answers the first question", [data([], "5.6.7.8:38081")], "unclear"],
    ["another node answers the second question", [data([]), data([row(ORIGIN, 7)], "5.6.7.8:38081")], "unclear"],
    ["nobody answers the first question", [error(408, "GetUnspents: sql request timeout")], "unclear"],
    ["nobody answers the second question", [data([]), none], "unclear"],
  ])("when %s", async (_case, list, expected) => {
    answers(...list);
    expect(await trace()).toEqual(expected);
  });

  it("cannot say anything about a node without a name", async () => {
    answers({ kind: "data", data: [] }, { kind: "data", data: [row(ORIGIN, 7)] });
    expect(await traceCoin(coin, "PMe", [TX], refusal())).toBe("unclear");
  });
});
