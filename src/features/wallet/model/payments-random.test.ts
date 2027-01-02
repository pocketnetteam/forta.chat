/** A person who wants to pay once and keeps trying until the app says "sent", on
 *  a network and a phone that misbehave at random. Every seed is a story. */
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { MIN_FEE, SimulatedNetwork } from "../__tests__/simulated-network";

const ME = "PMe";
const address = ref<string | null>(ME);
const outbox = new Map<string, string>();

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({
    get address() { return address.value; },
    get isAuthenticated() { return address.value !== null; },
  }),
}));
vi.mock("@/shared/api/sdk-bridge", () => ({ getPocketnetInstance: () => ({ user: { keys: () => ({}) } }) }));
const queueTransferMessage = vi.hoisted(() => vi.fn());
vi.mock("@/features/messaging/model/transfer-message", () => ({ queueTransferMessage }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { deletePayment, loadPayments } from "../lib/payment-db";
import { PaymentError } from "../lib/payment-error";
import { usePaymentsStore } from "./payments-store";
import { useWallet } from "./use-wallet";

const STORIES = 120;
const STEPS = 25;
const HOUR = 60 * 60_000;

/** mulberry32: the same seed gives the same story. */
function randomOf(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Everything under way gets as far as it can, so that a dead app is really still. */
const settle = async () => {
  for (let i = 0; i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function story(seed: number) {
  const random = randomOf(seed);
  const chance = (p: number) => random() < p;
  const anyOf = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  for (const { id } of await loadPayments()) await deletePayment(id);
  outbox.clear();
  address.value = ME;
  const net = new SimulatedNetwork(3);
  net.fund(ME, 100, 80, 60, 55);
  net.install();

  /** The system kills the app at one of its next requests: neither that one nor
   *  any later one is answered. `after`: a gateway has got it all the same. */
  let death: { requestsLeft: number; when: "before" | "after"; done: () => void } | null = null;
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
    if (!death || --death.requestsLeft >= 0) return send(...request);
    const { when, done } = death;
    if (when === "after") await send(...request).catch(() => {});
    done();
    return new Promise(() => {});
  });
  const isDead = () => death !== null && death.requestsLeft < 0;
  const start = () => {
    death = null;
    setActivePinia(createPinia());
  };
  start();

  let isDisturbed = false;
  const isSent = async () => outbox.size > 0 || (await loadPayments()).some((p) => p.state === "sent");

  for (let step = 0; step < STEPS && !await isSent(); step++) {
    for (const node of net.nodes) {
      node.line = chance(0.5) ? "ok" : anyOf(["down", "mute"]);
      node.refusal = chance(0.15) ? MIN_FEE : null;
    }
    net.isConnected = chance(0.7);
    net.sdkNode = anyOf(net.nodes);
    const time = random();
    if (time < 0.25) net.mine(chance(0.3) ? anyOf(net.nodes) : undefined);
    if (time < 0.03) net.clearMempools(); // the phone was off for more than a week
    vi.setSystemTime(Date.now() + (time < 0.03 ? 9 * 24 * HOUR : time < 0.15 ? 2 * HOUR : random() * HOUR / 6));
    if (net.taken.size > 0 && chance(0.1)) {
      try { net.bring(anyOf([...net.taken]), anyOf(net.nodes)); } catch { /* turned down */ }
    }
    if (chance(0.05)) {
      const coins = net.unspent(net.nodes[0], ME);
      net.nodes[0].refusal = null;
      if (coins.length > 0) net.spendElsewhere([`${coins[0].txid}:${coins[0].vout}`]);
      isDisturbed = true;
    }
    if (chance(0.2)) {
      address.value = "POther";
      start();
      await usePaymentsStore().checkAll();
      address.value = ME;
    }
    if (chance(0.2)) start();

    // What the dialog offers: the form, or one of two buttons.
    const payments = usePaymentsStore();
    await payments.reload();
    const open = payments.openPaymentTo("PAnna");
    const killed = new Promise<void>((done) => {
      if (chance(0.2)) death = { requestsLeft: Math.floor(random() * 5), when: anyOf(["before", "after"]), done };
    });
    const tap = open?.state === "unanswered" ? payments[anyOf(["check", "resend"] as const)](open.id)
      : useWallet().sendTransfer({
        receiver: "PAnna", receiverName: "Anna", amount: anyOf([50, 45]), feeDirection: "exclude", roomId: "!anna",
      });
    await Promise.race([killed, tap.catch((e: unknown) => {
      if (!(e instanceof PaymentError)) throw e;
    })]);
    if (isDead()) {
      await settle();
      start();
    }
    death = null;
  }

  // Everything works again, and the app has some time.
  const saidSent = await isSent();
  net.setLines("ok");
  for (const node of net.nodes) node.refusal = null;
  net.mine();
  net.mine();
  start();
  await usePaymentsStore().checkAll();
  await usePaymentsStore().checkAll();
  death = { requestsLeft: 0, when: "before", done: () => {} };
  await settle();
  return { paid: net.paidTo("PAnna"), messages: outbox.size, saidSent, isDisturbed };
}

it(`pays at most once and says so once (${STORIES} stories)`, async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(console, "info").mockImplementation(() => {});
  queueTransferMessage.mockImplementation(async (message: { clientId: string; account: string; txId: string }) => {
    if (message.account !== address.value) return false;
    if (!outbox.has(message.clientId)) outbox.set(message.clientId, message.txId);
    return true;
  });

  let paidStories = 0;
  for (let seed = 1; seed <= STORIES; seed++) {
    vi.setSystemTime(1_800_000_000_000);
    const { paid, messages, saidSent, isDisturbed } = await story(seed);
    const label = `story ${seed}`;
    expect(paid.length, label).toBeLessThanOrEqual(1);
    expect(messages, label).toBeLessThanOrEqual(1);
    if (paid.length === 1) expect(messages, label).toBe(1);
    if (saidSent && !isDisturbed) expect(paid, label).toHaveLength(1);
    paidStories += paid.length;
  }
  expect(paidStories).toBeGreaterThan(STORIES / 2);
});
