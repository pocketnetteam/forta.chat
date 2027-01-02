/** One confirmed intent to pay leads to at most one payment, whatever becomes of the answer. */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { MEMPOOL_FULL, MIN_FEE, SimulatedNetwork } from "../__tests__/simulated-network";

const ME = "PMe";
const address = ref<string | null>(ME);
const { queueTransferMessage, toast } = vi.hoisted(() => ({
  queueTransferMessage: vi.fn<(message: { clientId: string; txId: string }) => Promise<boolean>>(),
  toast: vi.fn(),
}));

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({
    get address() { return address.value; },
    get isAuthenticated() { return address.value !== null; },
  }),
}));
vi.mock("@/shared/api/sdk-bridge", () => ({ getPocketnetInstance: () => ({ user: { keys: () => ({}) } }) }));
vi.mock("@/features/messaging/model/transfer-message", () => ({ queueTransferMessage }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));

import { deletePayment, loadPayments } from "../lib/payment-db";
import { usePaymentsStore } from "./payments-store";
import { useWallet, type TransferRequest } from "./use-wallet";

const HOUR = 60 * 60_000;
let net: SimulatedNetwork;

/** The app after a start: nothing in memory, the database as it was left. */
function restart(): void {
  setActivePinia(createPinia());
}

const pay = (receiver = "PAnna", amount = 50, more: Partial<TransferRequest> = {}) => useWallet().sendTransfer({
  receiver, receiverName: receiver.slice(1), amount, feeDirection: "exclude", roomId: `!${receiver}`, note: "for lunch", ...more,
});
const differentTransactions = () => new Set(net.broadcasts.map((b) => b.txId)).size;
/** Lets `Date.now` jump without stopping the timers the database runs on. */
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** A payment without an answer from any gateway. Did a node take it all the same? */
async function unanswered(line: "mute" | "down", receiver?: string, amount?: number) {
  net.setLines(line);
  const payment = await pay(receiver, amount);
  net.setLines("ok");
  expect(payment.state).toBe("unanswered");
  return payment;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  queueTransferMessage.mockResolvedValue(true);
  address.value = ME;
  for (const { id } of await loadPayments()) await deletePayment(id);
  net = new SimulatedNetwork();
  net.fund(ME, 100, 80, 60);
  net.install();
  restart();
});

describe("a payment without an answer", () => {
  it("is found right away when only the answer to the broadcast got lost", async () => {
    for (const node of net.nodes) node.answersToLose = 1;

    expect((await pay()).state).toBe("sent");
    expect(net.broadcasts).toHaveLength(2);
    expect(differentTransactions()).toBe(1);
  });

  it.each([
    ["a node had taken it", "mute"],
    ["it had not reached any node", "down"],
  ] as const)("is paid once when it is sent again, and %s", async (_case, line) => {
    const { id, txId } = await unanswered(line);

    expect(await usePaymentsStore().resend(id)).toBe("sent");
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
    expect(net.broadcasts.map((b) => b.txId)).toEqual(Array(net.broadcasts.length).fill(txId));
  });

  it("comes back instead of a second payment to the same person", async () => {
    const first = await unanswered("down");
    const before = net.broadcasts.length;

    expect(await pay("PAnna", 50)).toMatchObject({ id: first.id, state: "unanswered" });
    expect(await pay("PAnna", 7)).toMatchObject({ id: first.id, amount: 50 });
    expect(await pay("PAnna", 5000)).toMatchObject({ id: first.id, amount: 50 });
    expect(net.broadcasts).toHaveLength(before);
  });

  it("is still there after a restart, a sign-out and a change of accounts", async () => {
    const { id, txId } = await unanswered("down");
    address.value = "POther";
    restart();
    await usePaymentsStore().checkAll();
    expect(usePaymentsStore().unanswered).toEqual([]);

    address.value = ME;
    restart();
    expect(await pay()).toMatchObject({ id, txId, state: "unanswered" });
    expect(await usePaymentsStore().resend(id)).toBe("sent");
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("is found by itself later, also after a restart", async () => {
    const { id } = await unanswered("mute");
    restart();
    await usePaymentsStore().checkAll();

    expect(usePaymentsStore().byId(id)?.state).toBe("sent");
    expect(toast).toHaveBeenCalledWith("50 PKOIN sent to Anna", "success", expect.any(Number));
  });

  it("keeps its coins out of a payment to somebody else", async () => {
    const anna = await unanswered("down");
    const boss = await pay("PBoss", 30);

    expect(boss.state).toBe("sent");
    expect(boss.inputs.filter((coin) => anna.inputs.includes(coin))).toEqual([]);
    await usePaymentsStore().resend(anna.id);
    net.mine();
    expect([net.paidTo("PAnna"), net.paidTo("PBoss")]).toEqual([[50], [30]]);
  });

  it("says so when the other coins do not suffice", async () => {
    await unanswered("down", "PAnna", 150); // takes 100 + 80
    await expect(pay("PBoss", 70)).rejects.toMatchObject({ key: "wallet.coinsHeld" });
    await expect(useWallet().estimateFees("PBoss", 70, "exclude")).rejects.toMatchObject({ key: "wallet.coinsHeld" });
    await expect(pay("PBoss", 5000)).rejects.toThrow("Insufficient balance");
    expect((await pay("PBoss", 50)).state).toBe("sent");
  });

  it("is not given up while it is being sent again", async () => {
    const { id } = await unanswered("down");
    later(HOUR + 1000);
    const { resend, check } = usePaymentsStore();
    expect(await Promise.all([resend(id), check(id)])).toEqual(["sent", "sent"]);
  });

  it("may be replaced after an hour, by a transaction that excludes it", async () => {
    const old = await unanswered("down");
    later(HOUR - 1000);
    expect(await usePaymentsStore().check(old.id)).toBe("unknown");
    expect(await pay()).toMatchObject({ id: old.id, state: "unanswered" });

    later(2000);
    await usePaymentsStore().checkAll();
    const replacement = await pay("PAnna", 55);
    expect(replacement).toMatchObject({ id: old.id, state: "sent", amount: 55 });
    expect(replacement.inputs[0]).toBe(old.inputs[0]);
  });
});

describe("a refusal", () => {
  it("of every node asked ends the payment, and Retry signs a new one", async () => {
    net.nodes[0].refusal = MIN_FEE;
    await expect(pay()).rejects.toMatchObject({ key: "wallet.refused", params: { reason: MIN_FEE.message } });
    expect(usePaymentsStore().all).toEqual([]);

    net.nodes[0].refusal = null;
    expect((await pay()).state).toBe("sent");
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("is no proof while an earlier attempt has no answer", async () => {
    // Gateway 0 takes the payment, but only the refusal of gateway 1 is heard.
    net.isConnected = false;
    net.nodes[0].line = "mute";
    net.nodes[1].refusal = MIN_FEE;
    net.sdkNode = net.nodes[1];
    await expect(pay()).rejects.toMatchObject({ key: "wallet.refused" });
    const [first] = usePaymentsStore().all;
    expect(first).toMatchObject({ state: "released", hex: "" });

    // The person pays again and reaches gateway 1 only: two transactions exist
    // now, and whichever comes first excludes the other.
    net.nodes[0].line = "down";
    net.nodes[1].refusal = null;
    later(5000);
    const second = await pay();
    expect(second.txId).not.toBe(first.txId);
    expect(second.inputs[0]).toBe(first.inputs[0]);
    expect(net.nodes.map((n) => n.mempool.size)).toEqual([1, 1]);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("because of the earlier transaction means that this one is on its way", async () => {
    net.isConnected = false;
    net.nodes[0].line = "mute";
    net.nodes[1].refusal = MIN_FEE;
    net.sdkNode = net.nodes[1];
    await expect(pay()).rejects.toMatchObject({ key: "wallet.refused" });
    const [first] = usePaymentsStore().all;

    net.nodes[0].line = "ok"; // answers "txn-mempool-conflict" to a second one
    expect(await pay("PAnna", 55)).toMatchObject({ id: first.id, state: "sent", txId: first.txId, amount: 50 });
  });

  it("for spent inputs can mean that the payment was confirmed", async () => {
    const { id, txId } = await unanswered("mute");
    net.mine();
    net.spendElsewhere([`${txId}:0`, `${txId}:1`]); // the receiver, and our change
    net.mine();

    expect(await usePaymentsStore().resend(id)).toBe("sent");
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("for inputs that something else has spent sets the person free", async () => {
    const { id, inputs } = await unanswered("down");
    net.spendElsewhere(inputs);
    // Only in a mempool so far: that transaction can still fail.
    expect(await usePaymentsStore().resend(id)).toBe("in-use");
    expect(await pay()).toMatchObject({ id, state: "unanswered" });

    net.mine();
    await expect(usePaymentsStore().resend(id)).rejects.toMatchObject({ key: "wallet.coinsSpent" });
    expect(await pay()).toMatchObject({ state: "sent", others: [] });
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("for another coin than the shared one leaves that one to be shared", async () => {
    const { id, inputs } = await unanswered("down", "PAnna", 150); // takes 100 + 80
    net.spendElsewhere([inputs[1]]);
    net.mine();
    await expect(usePaymentsStore().resend(id)).rejects.toMatchObject({ key: "wallet.coinsSpent" });

    const replacement = await pay("PAnna", 20);
    expect(replacement).toMatchObject({ id, state: "sent" });
    expect(replacement.inputs[0]).toBe(inputs[0]);
  });

  it("for lack of space is no success, although the node goes on listing the payment", async () => {
    net.nodes[0].line = "down";
    net.nodes[1].refusal = MEMPOOL_FULL;
    await expect(pay()).rejects.toMatchObject({ key: "wallet.refused" });
    expect(usePaymentsStore().all).toMatchObject([{ state: "released" }]);
  });

  it("of a node that lags behind sends the payment on to the next gateway", async () => {
    net.nodes[0].height = 0;
    net.isConnected = false;
    net.sdkNode = net.nodes[1];

    expect((await pay()).state).toBe("sent");
    expect(net.broadcasts.map((b) => b.gateway)).toEqual([0, 1]);
  });
});

describe("a released payment", () => {
  it("shares a coin with its replacement, so the old one cannot come on top", async () => {
    const old = await unanswered("down");
    later(HOUR + 1000);
    expect(await usePaymentsStore().check(old.id)).toBe("released");

    const replacement = await pay("PAnna", 55);
    expect(replacement).toMatchObject({ id: old.id, state: "sent", amount: 55 });
    expect(replacement.inputs[0]).toBe(old.inputs[0]);
    // Somebody brings the old one to a node after all.
    expect(() => net.bring(old.hex)).toThrow(expect.objectContaining({ message: "txn-mempool-conflict" }));
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([55]);
  });

  it("that turns up in a block after all is announced instead of paid again", async () => {
    const { id } = await unanswered("mute");
    const [{ hex }] = net.broadcasts;
    net.clearMempools();
    later(HOUR + 1000);
    expect(await usePaymentsStore().check(id)).toBe("released");
    net.bring(hex);
    net.mine();

    expect(await pay()).toMatchObject({ id, state: "sent" });
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("gives way to a payment with other coins when something else has spent its coin", async () => {
    const { id, inputs } = await unanswered("down");
    later(HOUR + 1000);
    await usePaymentsStore().check(id);
    net.spendElsewhere(inputs);
    // Only in a mempool so far: that transaction can fail, and the old payment go through.
    await expect(pay()).rejects.toMatchObject({ key: "wallet.coinsInUse" });

    net.mine();
    const fresh = await pay();
    expect(fresh).toMatchObject({ state: "sent", others: [] });
    expect(fresh.id).not.toBe(id);
    expect(fresh.inputs).not.toContain(inputs[0]);
  });

  it("keeps its coin for its replacement as long as others suffice", async () => {
    const { id, inputs } = await unanswered("down");
    later(HOUR + 1000);
    await usePaymentsStore().check(id);
    net.fund(ME, 500);
    // The fee for its replacement counts it in: two coins instead of one.
    expect(await useWallet().estimateFees("PBoss", 300, "exclude")).toBeCloseTo(0.0023, 5);
    expect(await useWallet().estimateFees("PAnna", 300, "exclude")).toBeCloseTo(0.0038, 5);
    expect((await pay("PBoss", 30)).inputs).not.toContain(inputs[0]);
    expect((await pay("PElse", 200)).inputs).toContain(inputs[0]);
  });

  it("is not forgotten because of its age: it may have been confirmed while the phone was off", async () => {
    net.isConnected = false;
    net.nodes[0].line = "mute";
    net.nodes[1].line = "down";
    const { id } = await pay();
    net.mine(net.nodes[1]);
    later(40 * 24 * HOUR);

    // The only gateway that answers now has not even heard of that block.
    net.nodes[0].line = "down";
    net.nodes[1].line = "ok";
    net.sdkNode = net.nodes[1];
    await usePaymentsStore().checkAll(); // the one that runs already
    await usePaymentsStore().checkAll();
    expect(usePaymentsStore().byId(id)?.state).toBe("released");
    await pay();
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("is asked for in the background once an hour, not with every block for good", async () => {
    const { id } = await unanswered("mute");
    const [{ hex }] = net.broadcasts;
    net.clearMempools();
    later(HOUR + 1000);
    const { check, checkAll, byId } = usePaymentsStore();
    await check(id);
    await checkAll(); // the one that runs already
    await checkAll();
    net.bring(hex);
    net.mine();
    const requests = vi.spyOn(globalThis, "fetch");
    await checkAll();
    expect(requests).not.toHaveBeenCalled();

    later(HOUR);
    await checkAll();
    expect(byId(id)?.state).toBe("sent");
  });

  it("is not sent again: only a new transaction can replace it", async () => {
    const { id } = await unanswered("down");
    later(HOUR + 1000);
    await usePaymentsStore().check(id);
    const before = net.broadcasts.length;
    expect(await usePaymentsStore().resend(id)).toBe("released");
    expect(net.broadcasts).toHaveLength(before);
  });
});

describe("two windows", () => {
  const inWindow = (pinia: ReturnType<typeof createPinia>, receiver: string, amount?: number) => {
    setActivePinia(pinia);
    return pay(receiver, amount);
  };

  it("make one payment out of the same one", async () => {
    const results = await Promise.all([createPinia(), createPinia()].map((pinia) => inWindow(pinia, "PAnna")));
    expect(new Set(results.map((p) => p.id)).size).toBe(1);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("replace a released one only once", async () => {
    const old = await unanswered("down");
    later(HOUR + 1000);
    await usePaymentsStore().check(old.id);
    net.broadcasts.length = 0;

    const results = await Promise.all([55, 56].map((amount) => inWindow(createPinia(), "PAnna", amount)));
    expect(new Set(results.map((p) => p.txId)).size).toBe(1);
    expect(differentTransactions()).toBe(1);
    expect(await loadPayments()).toMatchObject([{ id: old.id, others: [{ txId: old.txId }] }]);
  });

  it("do not use the same coins for two different ones", async () => {
    const results = await Promise.allSettled([
      inWindow(createPinia(), "PAnna"), inWindow(createPinia(), "PBoss"),
    ]);
    net.mine();
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect([...net.paidTo("PAnna"), ...net.paidTo("PBoss")]).toEqual([50]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { key: "wallet.coinsInUse" } });
  });
});
