/** What is kept, said and logged about a payment besides the money itself. */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { MIN_FEE, SimulatedNetwork } from "../__tests__/simulated-network";

const ME = "PMe";
const address = ref<string | null>(ME);
/** Account whose chats are open; the outbox takes a message once per client ID. */
let openChats: string | null = ME;
const outbox = new Map<string, Record<string, unknown>>();

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({
    get address() { return address.value; },
    get isAuthenticated() { return address.value !== null; },
  }),
}));
vi.mock("@/shared/api/sdk-bridge", () => ({ getPocketnetInstance: () => ({ user: { keys: () => ({ secret: "SECRETKEY" }) } }) }));
const queue = vi.hoisted(() => vi.fn());
vi.mock("@/features/messaging/model/transfer-message", () => ({ queueTransferMessage: queue }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { deletePayment, loadPayments, updatePayment } from "../lib/payment-db";
import { usePaymentsStore } from "./payments-store";
import { useWallet } from "./use-wallet";

const HOUR = 60 * 60_000;
let net: SimulatedNetwork;
const restart = () => setActivePinia(createPinia());
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const checkAll = async () => {
  await usePaymentsStore().checkAll(); // one may be running already
  await usePaymentsStore().checkAll();
};
const pay = (amount = 50, roomId: string | null = "!anna") => useWallet().sendTransfer({
  receiver: "PAnna", receiverName: "Anna", amount, feeDirection: "exclude", roomId, note: "for lunch",
});
async function unanswered(line: "mute" | "down", amount?: number) {
  net.setLines(line);
  const payment = await pay(amount);
  net.setLines("ok");
  return payment;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.restoreAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  queue.mockReset().mockImplementation(async (message: { clientId: string; account: string }) => {
    if (openChats !== message.account) return false;
    if (!outbox.has(message.clientId)) outbox.set(message.clientId, message);
    return true;
  });
  outbox.clear();
  address.value = ME;
  openChats = ME;
  for (const { id } of await loadPayments()) await deletePayment(id);
  net = new SimulatedNetwork();
  net.fund(ME, 100, 80);
  net.install();
  restart();
});

describe("the chat message about a payment", () => {
  it("is written once, into the chat the payment was made for", async () => {
    const { id, txId } = await pay();
    await checkAll();

    expect(queue).toHaveBeenCalledTimes(1);
    expect(outbox.get(id)).toEqual({ clientId: id, account: ME, roomId: "!anna", txId, note: "for lunch" });
  });

  it("waits until the payment is certain, and is written once then", async () => {
    const { id, txId } = await unanswered("down");
    await checkAll();
    expect(outbox.size).toBe(0);

    await usePaymentsStore().resend(id);
    restart();
    net.mine();
    await checkAll();
    expect([...outbox.values()]).toMatchObject([{ clientId: id, txId, note: "for lunch" }]);
    expect(queue).toHaveBeenCalledTimes(1);
  });

  it("is written after the next start if the app died right after the payment", async () => {
    queue.mockImplementation(() => new Promise(() => {}));
    void pay();
    await vi.waitFor(() => expect(queue).toHaveBeenCalled());
    expect(outbox.size).toBe(0);

    queue.mockImplementation(async (message: { clientId: string }) => { outbox.set(message.clientId, message); return true; });
    restart();
    await checkAll();
    expect(outbox.size).toBe(1);
  });

  it("waits for the chats of its own account", async () => {
    openChats = null;
    const { id } = await pay();
    expect(usePaymentsStore().byId(id)).toMatchObject({ state: "sent", announced: false });

    address.value = "POther";
    openChats = "POther";
    later(48 * HOUR);
    await checkAll();
    expect(outbox.size).toBe(0);

    address.value = ME;
    openChats = ME;
    await checkAll();
    expect([...outbox.keys()]).toEqual([id]);
  });

  it("that cannot be written now does not make the payment a failed one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    queue.mockRejectedValueOnce(new Error("no room for !anna"));
    const { id } = await pay();
    expect(usePaymentsStore().byId(id)).toMatchObject({ state: "sent", announced: false });
    expect(warn.mock.calls).toEqual([["[wallet] message about a payment waits:", "Error"]]);

    await checkAll();
    expect([...outbox.keys()]).toEqual([id]);
  });

  it("names the transaction that went through when an older one did", async () => {
    const old = await unanswered("mute");
    const [{ hex }] = net.broadcasts;
    net.clearMempools();
    later(HOUR + 1000);
    await checkAll();
    net.setLines("down");
    expect(await pay(55)).toMatchObject({ id: old.id, state: "unanswered" });

    net.setLines("ok");
    net.bring(hex);
    net.mine();
    await checkAll();
    expect(usePaymentsStore().byId(old.id)).toMatchObject({ state: "sent", txId: old.txId, amount: 50 });
    expect([...outbox.values()]).toMatchObject([{ txId: old.txId }]);
  });

  it("does not exist for a payment without a chat", async () => {
    expect(await pay(50, null)).toMatchObject({ state: "sent", announced: true });
    expect(queue).not.toHaveBeenCalled();
  });
});

describe("the record of a payment", () => {
  it("is on the disk before the payment is on its way", async () => {
    const order: string[] = [];
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      order.push((value as { state: string }).state);
      return put.call(this, value, key);
    });
    const { fetch: send } = globalThis;
    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => { order.push("request"); return send(...args); });
    await pay();
    expect(order.slice(0, 3)).toEqual(["unanswered", "request", "sent"]);
  });

  it("is a condition for sending", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    await expect(pay()).rejects.toMatchObject({ key: "wallet.notStored" });
    expect(net.broadcasts).toEqual([]);
  });

  it("that cannot be brought up to date does not turn a payment into a failed one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      return put.call(this, value, key);
    }).mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    expect((await pay()).state).toBe("sent");

    vi.restoreAllMocks();
    restart();
    await checkAll();
    expect(usePaymentsStore().all).toMatchObject([{ state: "sent", announced: true }]);
    expect(outbox.size).toBe(1);
  });

  it("holds no key, and no signed transaction once it is sent", async () => {
    await unanswered("down");
    expect(JSON.stringify(await loadPayments())).not.toContain("SECRETKEY");
    await usePaymentsStore().resend((await loadPayments())[0].id);
    const [record] = await loadPayments();
    expect(record).toMatchObject({ state: "sent", hex: "" });
    expect(record.note).toBeUndefined();
  });

  it("stays sent, whatever another window still believes", async () => {
    const { id, txId } = await pay();
    expect(await updatePayment(id, { state: "released", txId: "other" })).toMatchObject({ state: "sent", txId });
    expect(await loadPayments()).toMatchObject([{ state: "sent", txId }]);
  });

  it("loses the signed transaction when that is not to be sent any more", async () => {
    const { id } = await unanswered("down");
    later(HOUR + 1000);
    await checkAll();
    expect(await loadPayments()).toMatchObject([{ id, state: "released", hex: "" }]);
  });

  it("goes an hour after the payment was sent, and not before it is settled", async () => {
    await pay();
    await checkAll();
    expect(await loadPayments()).toHaveLength(1);
    later(HOUR + 1000);
    expect(await loadPayments()).toEqual([]);

    const { id } = await unanswered("down");
    address.value = null;
    later(400 * 24 * HOUR);
    expect(await loadPayments()).toMatchObject([{ id, state: "unanswered" }]);
  });

  it("is not made with the keys of another account", async () => {
    const paying = pay();
    address.value = "POther";
    await expect(paying).rejects.toMatchObject({ key: "wallet.transactionError" });
    expect(net.broadcasts).toEqual([]);
    expect(await loadPayments()).toEqual([]);
  });
});

it("logs the state, the time and the start of the transaction ID, nothing else", async () => {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  }
  const { id, txId, hex } = await unanswered("down", 51.25);
  await usePaymentsStore().resend(id);
  net.nodes[0].refusal = MIN_FEE;
  await pay(5).catch(() => {});

  expect(lines).toContain(`[wallet] payment ${txId.slice(0, 8)}: sent`);
  expect(lines.filter((line) => line.startsWith("[wallet] payment")).length).toBeGreaterThan(3);
  for (const secret of [hex, txId, "PAnna", "PMe", "Anna", "!anna", "lunch", "51.25", "SECRETKEY", MIN_FEE.message]) {
    expect(lines.filter((line) => line.includes(secret))).toEqual([]);
  }
});
