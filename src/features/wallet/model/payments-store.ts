/**
 * PKOIN payments from their signature to a settled outcome.
 *
 * One confirmed intent to pay leads to at most one payment:
 * - A payment is stored before it is sent, and sending it again means the same
 *   bytes, which the chain takes only once.
 * - While nobody can tell what became of it, there is no new payment to the same
 *   person, and its coins are set aside for the others.
 * - Once a node has refused it, or nodes have not known it for an hour, a new
 *   transaction may replace it. That one spends the same coin, so the chain can
 *   take only one of the two, should the old one turn up after all.
 * - Only what provably cannot go through any more is forgotten. Its age proves
 *   nothing: it may have been confirmed while the phone was off.
 */
import { defineStore } from "pinia";
import { computed, shallowRef } from "vue";
import { useAuthStore } from "@/entities/auth";
import { queueTransferMessage } from "@/features/messaging/model/transfer-message";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import { claimPayment, deletePayment, loadPayments, updatePayment, type Payment } from "../lib/payment-db";
import { PaymentError } from "../lib/payment-error";
import { broadcastTransaction, findTransaction, traceCoin, type Refusal } from "../lib/payment-network";

/** What nodes do not know this long after its last broadcast has hardly arrived:
 *  blocks come every minute, and a node hands a transaction on at once. */
const RELEASE_AFTER_MS = 60 * 60_000;
/** A released one is kept for good, so the background check asks for it rarely. */
const ASK_RELEASED_EVERY_MS = 60 * 60_000;

/** What is known about a payment after asking for it or sending it again:
 *  - `unknown`: nodes answered, none has it (yet);
 *  - `silent`: no node answered;
 *  - `in-use`: something else is spending its coins. */
export type PaymentAnswer = "sent" | "unknown" | "silent" | "in-use" | "released";

const transactionIds = (payment: Payment): string[] => [payment.txId, ...payment.others.map((o) => o.txId)];

export const usePaymentsStore = defineStore("payments", () => {
  const authStore = useAuthStore();
  const { toast } = useToast();

  /** Everything stored on this device; the database is the source of truth. */
  const all = shallowRef<Payment[]>([]);
  const own = computed(() => all.value.filter((p) => p.account === authStore.address));
  const unanswered = computed(() => own.value.filter((p) => p.state === "unanswered"));
  const coinsOf = (payments: Payment[]): Set<string> => new Set(payments.flatMap((p) => p.inputs));
  /** Coins that must not go into another payment now. */
  const coinsSetAside = computed(() => coinsOf(own.value.filter((p) => p.state !== "released")));
  /** Coins of payments that have hardly arrived: for others only if need be. */
  const coinsReleased = computed(() => coinsOf(own.value.filter((p) => p.state === "released")));

  const byId = (id: string): Payment | undefined => all.value.find((p) => p.id === id);
  /** The payment to this person that is not settled. There is at most one. */
  const openPaymentTo = (receiver: string): Payment | undefined =>
    own.value.find((p) => p.receiver === receiver && p.state !== "sent");

  /** The start of the transaction ID, state and time: nothing else about a payment is logged. */
  const log = (payment: Payment, what: string): void =>
    console.info(`[wallet] payment ${payment.txId.slice(0, 8)}: ${what}`);

  const show = (payment: Payment): void => {
    all.value = [...all.value.filter((p) => p.id !== payment.id), payment];
  };

  async function reload(): Promise<void> {
    all.value = await loadPayments();
  }

  /** What the network said counts even if it cannot be written down: the entry
   *  stays "unanswered" on the disk then, and is asked for again. */
  async function change(payment: Payment, what: Partial<Payment>): Promise<Payment> {
    const next = await updatePayment(payment.id, what).catch(() => undefined) ?? { ...payment, ...what };
    show(next);
    if (next.state !== payment.state) log(next, next.state);
    return next;
  }

  async function forget(payment: Payment): Promise<void> {
    await deletePayment(payment.id).catch(() => undefined);
    all.value = all.value.filter((p) => p.id !== payment.id);
    log(payment, "forgotten");
  }

  /** One thing at a time per payment. Every step starts from what is stored. */
  const running = new Map<string, Promise<unknown>>();
  function inTurn<T>(id: string, step: () => Promise<T>): Promise<T> {
    const turn = (running.get(id) ?? Promise.resolve()).then(step, step);
    running.set(id, turn);
    const done = (): void => {
      if (running.get(id) === turn) running.delete(id);
    };
    turn.then(done, done);
    return turn;
  }

  /** Puts the message about a payment into its chat, once, as soon as the chats
   *  of this account are open. */
  async function announce(payment: Payment): Promise<Payment> {
    const { id, account, roomId, txId, note } = payment;
    if (payment.announced || !roomId) return payment;
    try {
      if (!await queueTransferMessage({ clientId: id, account, roomId, txId, note })) return payment;
    } catch (e) {
      console.warn("[wallet] message about a payment waits:", e instanceof Error ? e.name : typeof e);
      return payment;
    }
    return change(payment, { announced: true, note: undefined });
  }

  /** Any transaction of this payment can be the one that went through. */
  async function markSent(payment: Payment, txId: string): Promise<"sent"> {
    const amount = payment.others.find((o) => o.txId === txId)?.amount ?? payment.amount;
    await announce(await change(payment, { state: "sent", txId, amount, hex: "", sentAt: Date.now() }));
    return "sent";
  }

  /** Sends the stored bytes. Throws only when no money has left with them. */
  async function broadcast(payment: Payment, isRepeat: boolean): Promise<PaymentAnswer> {
    const startedAt = Date.now();
    const result = await broadcastTransaction(payment.hex, payment.txId);
    log(payment, `broadcast${isRepeat ? " again" : ""} ${result.outcome} took=${Date.now() - startedAt}ms`);
    if (result.outcome === "accepted") return markSent(payment, payment.txId);
    if (result.outcome === "silent") {
      const found = await findTransaction(transactionIds(payment), false);
      return typeof found === "object" ? markSent(payment, found.txId) : found;
    }
    // Turned down by every node that has ever been asked to take it?
    const isNowhere = !isRepeat && !result.afterSilence;
    if (!isNowhere || payment.others.length > 0) return readRefusal(payment, result, isNowhere);
    await forget(payment);
    throw refusedError(result);
  }

  /**
   * A refusal does not prove that the payment has come to nothing: an earlier
   * attempt without an answer may have got through, or a transaction that this
   * one was to replace. Throws when nothing of the kind is known.
   */
  async function readRefusal(payment: Payment, refusal: Refusal, isNowhere: boolean): Promise<"sent" | "in-use"> {
    const { kind } = refusal;
    const txIds = transactionIds(payment);
    const found = await findTransaction(txIds, kind === "other");
    if (typeof found === "object") return markSent(payment, found.txId);

    // Its coins are gone or in use: for good, or can the other one still fail?
    const coin = kind === "spent" ? await traceCoin(payment.coin, payment.account, txIds, refusal)
      : kind === "conflict" ? "unclear" : "free";
    if (typeof coin === "object") return markSent(payment, coin.txId);
    if (coin === "unclear" && !isNowhere) return "in-use";
    // Without the coin that all its transactions spend, none can go through.
    if (coin === "taken") await forget(payment);
    else await change(payment, { state: "released", hex: "" });
    throw coin === "unclear" ? new PaymentError("wallet.coinsInUse") : refusedError(refusal);
  }

  const refusedError = ({ kind, reason }: Refusal): PaymentError =>
    kind === "other" ? new PaymentError("wallet.refused", { reason }) : new PaymentError("wallet.coinsSpent");

  /**
   * Stores a signed payment and sends it. Returns it as `sent` or `unanswered`,
   * or the earlier payment that stands in the way of it. Throws when no money
   * has left.
   */
  function send(payment: Payment): Promise<Payment> {
    return inTurn(payment.id, async () => {
      const inTheWay = await claimPayment(payment);
      show(inTheWay ?? payment);
      // Another window has just given one up: the next try replaces that one.
      if (inTheWay?.state === "released") throw new PaymentError("wallet.transactionError");
      if (inTheWay) return inTheWay;
      await broadcast(payment, false);
      return byId(payment.id) ?? payment;
    });
  }

  /** Sends the very same transaction again. */
  function resend(id: string): Promise<PaymentAnswer> {
    return inTurn(id, async () => {
      const stored = await updatePayment(id, { unansweredSince: Date.now() });
      if (stored) show(stored);
      return stored?.state === "unanswered" ? broadcast(stored, true) : stored?.state ?? "released";
    });
  }

  /** Asks the network what became of a payment. */
  function check(id: string): Promise<PaymentAnswer> {
    return inTurn(id, async () => {
      const payment = byId(id);
      if (!payment || payment.state === "sent") return payment ? "sent" : "released";
      const found = await findTransaction(transactionIds(payment), payment.state === "released");
      if (typeof found === "object") return markSent(payment, found.txId);
      if (found === "silent") return "silent";
      if (payment.state === "unanswered") {
        if (Date.now() - payment.unansweredSince <= RELEASE_AFTER_MS) return "unknown";
        await change(payment, { state: "released", hex: "" });
      }
      return "released";
    });
  }

  /** When the background check last asked for a payment. */
  const askedAt = new Map<string, number>();

  async function checkOwn(): Promise<void> {
    await reload();
    for (const { id, state, account } of own.value) {
      if (running.has(id)) continue;
      if (state === "sent") {
        await inTurn(id, async () => {
          const sent = byId(id);
          if (sent) await announce(sent);
        });
        continue;
      }
      if (state === "released" && Date.now() - (askedAt.get(id) ?? 0) < ASK_RELEASED_EVERY_MS) continue;
      askedAt.set(id, Date.now());
      const isSent = await check(id) === "sent";
      const payment = byId(id);
      if (isSent && payment && account === authStore.address) {
        toast(tRaw("wallet.sent", { amount: payment.amount, name: payment.receiverName }), "success", 6000);
      }
    }
  }

  /** Settles whatever is open, in the background: after a start, a sign-in, with every new block. */
  let checking: Promise<void> | null = null;
  function checkAll(): Promise<void> {
    checking ??= checkOwn()
      .catch((e: unknown) => console.warn("[wallet] open payments not checked:", e instanceof Error ? e.message : typeof e))
      .finally(() => { checking = null; });
    return checking;
  }

  return { all, unanswered, coinsSetAside, coinsReleased, byId, openPaymentTo, reload, send, resend, check, checkAll };
});
