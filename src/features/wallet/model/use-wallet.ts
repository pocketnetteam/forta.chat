import { storeToRefs } from "pinia";
import { getPocketnetInstance } from "@/shared/api/sdk-bridge";
import { useAuthStore } from "@/entities/auth";
import { useWalletStore, getApi } from "./wallet-store";
import { usePaymentsStore } from "./payments-store";
import type { Payment } from "../lib/payment-db";
import { PaymentError } from "../lib/payment-error";
import { SATOSHI, DUST_LIMIT, coinId, selectUtxos, type UTXO } from "../lib/utxo";

// Re-export so existing importers (`./use-wallet`) keep working.
export { SATOSHI, DUST_LIMIT, selectUtxos, type UTXO };

const MAX_FEE = 0.0999;

function getKeyPair() {
  const inst = getPocketnetInstance();
  if (!inst.user.keys) throw new Error("No signing keys");
  return inst.user.keys();
}

/** Build a raw transaction, returns { hex, virtualSize, txId } */
function buildTx(
  inputs: UTXO[],
  receiverAddress: string,
  amountSat: number,
  feeSat: number,
  senderAddress: string,
) {
  const keyPair = getKeyPair();
  const txb = new bitcoin.TransactionBuilder();

  for (const input of inputs) {
    txb.addInput(input.txid, input.vout, null, Buffer.from(input.scriptPubKey, "hex"));
  }

  // Receiver output
  txb.addOutput(receiverAddress, amountSat);

  // Change output
  const totalIn = inputs.reduce((s, u) => s + u.amountSat, 0);
  const change = totalIn - amountSat - feeSat;
  if (change > DUST_LIMIT) {
    txb.addOutput(senderAddress, change);
  }

  // Sign all inputs
  for (let i = 0; i < inputs.length; i++) {
    txb.sign(i, keyPair);
  }

  const tx = txb.build();
  return { hex: tx.toHex(), virtualSize: tx.virtualSize(), txId: tx.getId() };
}

export interface TransferRequest {
  receiver: string;
  receiverName: string;
  amount: number;
  feeDirection: "include" | "exclude";
  /** Chat that gets the message about the transfer; null: there is none. */
  roomId: string | null;
  note?: string;
}

export function useWallet() {
  const authStore = useAuthStore();
  const walletStore = useWalletStore();
  const payments = usePaymentsStore();

  function requireAddress(): string {
    const addr = authStore.address;
    if (!addr) throw new Error("No user address");
    return addr;
  }

  /** Coins for a transaction, without those of payments that nobody can tell
   *  about. Those of a released one could turn up as spent: only if need be. */
  function pickCoins(utxos: UTXO[], targetSat: number, firstCoin?: UTXO): UTXO[] {
    const free = utxos.filter((coin) => !payments.coinsSetAside.has(coinId(coin)));
    const best = free.filter((coin) => !payments.coinsReleased.has(coinId(coin)));
    for (const coins of [best, free]) {
      try {
        return selectUtxos(coins, targetSat, firstCoin)[0];
      } catch { /* they do not suffice */ }
    }
    selectUtxos(utxos, targetSat, firstCoin); // throws unless only the coins set aside are missing
    throw new PaymentError("wallet.coinsHeld");
  }

  /** Estimate fees for a transfer */
  const estimateFees = async (
    receiverAddress: string,
    amount: number,
    feeDirection: "include" | "exclude",
  ): Promise<number> => {
    const address = requireAddress();
    const api = await getApi(address);

    // Get fee rate + UTXOs (cached, with timeout retry) in parallel
    const [feeResult, utxos] = await Promise.all([
      api.rpc("estimatesmartfee", [6]) as Promise<{ feerate: number }>,
      walletStore.getUtxos(),
      payments.reload(),
    ]);
    const feerate = feeResult.feerate;

    // Figure out how much we need
    const amountSat = Math.round(amount * SATOSHI);
    // For estimation, use a rough fee so we can select UTXOs
    const roughFeeSat = Math.round(0.001 * SATOSHI);
    const targetSat = feeDirection === "include" ? amountSat : amountSat + roughFeeSat;
    const selected = pickCoins(utxos, targetSat, payments.openPaymentTo(receiverAddress)?.coin);

    // Build a dummy tx to get virtualSize
    const dummyFeeSat = roughFeeSat;
    const { virtualSize } = buildTx(selected, receiverAddress, amountSat, dummyFeeSat, address);

    const totalFee = Math.min(virtualSize * feerate, MAX_FEE);
    return totalFee;
  };

  /**
   * Send a PKOIN transfer. Resolves with the payment: `sent`, or `unanswered`
   * when nobody can tell whether it went through. An earlier payment to this
   * person that is still open comes back instead of a second one. Rejects only
   * when no money has left.
   */
  const sendTransfer = async (request: TransferRequest): Promise<Payment> => {
    const { receiver, receiverName, amount, feeDirection, roomId, note } = request;
    const address = requireAddress();
    const openAtTap = payments.openPaymentTo(receiver);
    const api = await getApi(address);

    // Get fee rate + UTXOs + balance in parallel. Force a fresh UTXO fetch for
    // the actual send (cache is for the fee-estimation path) so we never sign
    // already-spent inputs — falls back to cache only if the fetch fails.
    const [feeResult, utxos, balanceInfo] = await Promise.all([
      api.rpc("estimatesmartfee", [6]) as Promise<{ feerate: number }>,
      walletStore.getUtxos({ force: true }),
      api.rpc("getaddressinfo", [address]) as Promise<{ balance: number }>,
      payments.reload(),
    ]);

    // An earlier payment to this person that did not arrive is replaced. The new
    // transaction spends its coin, whether that is still on offer or not, so only
    // one of them can go through. If it turns out just now that the earlier one
    // did, that was the payment.
    const earlier = openAtTap ? payments.byId(openAtTap.id) : payments.openPaymentTo(receiver);
    if (earlier && earlier.state !== "released") return earlier;
    // The transactions below are signed with the keys of whoever is signed in now.
    if (authStore.address !== address) throw new PaymentError("wallet.transactionError");

    const feerate = feeResult.feerate;
    const balance = balanceInfo.balance;
    const amountSat = Math.round(amount * SATOSHI);

    // First pass: estimate fee with rough size
    const roughFeeSat = Math.round(0.002 * SATOSHI);
    const targetSat = feeDirection === "include" ? amountSat : amountSat + roughFeeSat;
    const selected = pickCoins(utxos, targetSat, earlier?.coin);

    // Build tx to get actual size
    const { virtualSize } = buildTx(selected, receiver, amountSat, roughFeeSat, address);
    const feeSat = Math.round(Math.min(virtualSize * feerate, MAX_FEE) * SATOSHI);

    // Apply fee direction
    const actualAmountSat = feeDirection === "include" ? amountSat - feeSat : amountSat;
    const totalNeeded = feeDirection === "include" ? amount : amount + feeSat / SATOSHI;

    if (actualAmountSat <= DUST_LIMIT) throw new Error("Amount too small after fees");
    if (totalNeeded > balance) throw new Error("Insufficient balance");

    // Re-select UTXOs with correct fee
    const finalInputs = pickCoins(utxos, actualAmountSat + feeSat, earlier?.coin);

    // Build final transaction
    const { hex, txId } = buildTx(finalInputs, receiver, actualAmountSat, feeSat, address);
    try {
      return await payments.send({
        id: earlier?.id ?? crypto.randomUUID(),
        account: address,
        receiver, receiverName, amount, roomId, note, txId, hex,
        coin: finalInputs[0],
        inputs: finalInputs.map(coinId),
        others: earlier ? [{ txId: earlier.txId, amount: earlier.amount }, ...earlier.others] : [],
        state: "unanswered",
        unansweredSince: Date.now(),
        announced: !roomId,
      });
    } catch (e) {
      // Something else has spent the coin that they share, so neither the earlier
      // one nor this one can go through any more: pay with other coins.
      if (earlier && !payments.byId(earlier.id)) return await sendTransfer(request);
      throw e;
    } finally {
      // Whatever the answer was, these UTXOs may be spent now.
      walletStore.invalidateUtxos();
      void walletStore.refresh();
    }
  };

  const { isAvailable, balance, status } = storeToRefs(walletStore);

  return {
    isAvailable,
    balance,
    status,
    refresh: walletStore.refresh,
    estimateFees,
    sendTransfer,
  };
}
