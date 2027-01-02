/**
 * PKOIN payments whose outcome is not settled, kept on the device.
 *
 * A database of its own: the chat database goes away with a sign-out, and an
 * open payment has to survive that. The private key never gets in here; `hex`
 * is a signed transaction, so keep it out of logs and bug reports.
 */
import Dexie, { type Table } from "dexie";
import { PAYMENT_DB_NAME } from "@/shared/config";
import { PaymentError } from "./payment-error";
import { coinId, type UTXO } from "./utxo";

/**
 * - `unanswered`: nobody can tell yet. Its coins are set aside, and the person
 *   it goes to gets nothing but this very transaction.
 * - `released`: no node has it. A new transaction may replace it, one that
 *   spends the same `coin`. The signed one is not kept any longer.
 * - `sent`: a node or the chain has it.
 */
export type PaymentState = "unanswered" | "released" | "sent";

export interface Payment {
  /** Also the client ID of the chat message about it: one payment, one message. */
  id: string;
  account: string;
  receiver: string;
  receiverName: string;
  /** In PKOIN, as typed. */
  amount: number;
  /** Chat that gets the message about it; null: none. */
  roomId: string | null;
  note?: string;
  txId: string;
  /** The signed transaction while it is `unanswered`; the same bytes can go
   *  through only once. */
  hex: string;
  /** Every transaction ever signed for this payment spends this coin, so the
   *  chain can take only one of them. */
  coin: UTXO;
  /** All coins that the present one spends (`txid:vout`). */
  inputs: string[];
  /** The other transactions signed for this payment. */
  others: { txId: string; amount: number }[];
  state: PaymentState;
  /** Start of the last broadcast. */
  unansweredSince: number;
  sentAt?: number;
  /** The chat message is in the outbox, or there is none to write. */
  announced: boolean;
}

/** Nodes that lag behind still offer the coins of a payment just sent. */
const KEEP_SENT_MS = 60 * 60_000;

class PaymentDb extends Dexie {
  payments!: Table<Payment, string>;

  constructor() {
    // "strict": a payment has to be on the disk before it is on its way.
    super(PAYMENT_DB_NAME, { chromeTransactionDurability: "strict" });
    this.version(1).stores({ payments: "id" });
  }
}

const db = new PaymentDb();

/** Without its record a payment must not be sent: say so instead of failing with a database error. */
async function stored<T>(work: () => PromiseLike<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof PaymentError) throw e;
    console.error("[wallet] payment store failed:", e instanceof Error ? e.name : typeof e);
    throw new PaymentError("wallet.notStored");
  }
}

/** All payments of all accounts. Only those that are sent and told about go with
 *  time: age says nothing about what became of the others. */
export const loadPayments = (): Promise<Payment[]> => stored(async () => {
  await db.payments
    .filter((p) => p.state === "sent" && p.announced && Date.now() - (p.sentAt ?? 0) > KEEP_SENT_MS)
    .delete();
  return db.payments.toArray();
});

/**
 * Stores a signed payment before its first broadcast. Another window may have
 * been faster, so whatever forbids this payment is checked here once more.
 * Returns the payment that stands in the way of this one, if there is any.
 */
export const claimPayment = (payment: Payment): Promise<Payment | null> => stored(() =>
  db.transaction("rw", db.payments, async () => {
    const own = (await db.payments.toArray()).filter((p) => p.account === payment.account);
    const replaced = own.find((p) => p.id === payment.id);
    const others = own.filter((p) => p !== replaced);
    const inTheWay = replaced && replaced.state !== "released"
      ? replaced
      : others.find((p) => p.receiver === payment.receiver && p.state !== "sent");
    if (inTheWay) return inTheWay;
    if (replaced && !payment.inputs.includes(coinId(replaced.coin))) {
      throw new Error("all transactions of a payment have to spend the same coin");
    }
    if (others.some((p) => p.state === "unanswered" && p.inputs.some((coin) => payment.inputs.includes(coin)))) {
      throw new PaymentError("wallet.coinsInUse");
    }
    await db.payments.put(payment);
    return null;
  }));

/** What the network said is final: a payment that is sent stays sent. */
export const updatePayment = (id: string, change: Partial<Payment>): Promise<Payment | undefined> => stored(() =>
  db.transaction("rw", db.payments, async () => {
    const payment = await db.payments.get(id);
    if (!payment || (payment.state === "sent" && change.state && change.state !== "sent")) return payment;
    const next = { ...payment, ...change };
    await db.payments.put(next);
    return next;
  }));

export const deletePayment = (id: string): Promise<void> => stored(() => db.payments.delete(id));
