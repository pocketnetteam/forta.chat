<script setup lang="ts">
import { useChatStore } from "@/entities/chat";
import { useWallet } from "../model/use-wallet";
import { usePaymentsStore, type PaymentAnswer } from "../model/payments-store";
import { useWalletStore, formatPkoin } from "../model/wallet-store";
import { extractErrorMessage } from "../lib/extract-error";
import { PaymentError } from "../lib/payment-error";
import type { Payment } from "../lib/payment-db";
import { isTimeoutError, ERR_TOO_MANY_INPUTS } from "../lib/utxo";
import type { TranslationKey } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import Modal from "@/shared/ui/modal/Modal.vue";
import UnansweredPayment from "./UnansweredPayment.vue";

const props = defineProps<{
  show: boolean;
  receiverAddress: string;
  receiverName: string;
  /** The receiver's chat, where the message about the transfer goes; null: none. */
  roomId: string | null;
}>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const chatStore = useChatStore();
const { estimateFees, sendTransfer } = useWallet();
const walletStore = useWalletStore();
const payments = usePaymentsStore();
const { toast } = useToast();

const openChat = () => ({
  address: props.receiverAddress,
  name: props.receiverName,
  roomId: props.roomId,
});
/** Who gets the money and which chat gets the message about it, taken when the
 *  dialog opens. The props follow the open chat, and a tapped notification
 *  opens another chat behind the dialog. */
const target = ref(openChat());

const amount = ref("");
const message = ref("");
const feeDirection = ref<"exclude" | "include">("exclude");
const fees = ref<number | null>(null);
const sending = ref(false);
const error = ref("");
const feesLoading = ref(false);
// When set, the last action failed and can be retried by invoking this.
const retryAction = ref<null | (() => void)>(null);

/**
 * Map a thrown wallet error to user-facing text. Node timeouts (the 408
 * `GetUnspents` case from WEE-72) get a friendly "network busy" message with a
 * retry affordance instead of leaking the raw RPC JSON into the UI.
 */
const friendlyError = (e: unknown, fallbackKey: TranslationKey): string => {
  if (e instanceof PaymentError) return t(e.key, e.params);
  if (isTimeoutError(e)) return t("wallet.networkBusy");
  const raw = extractErrorMessage(e, t(fallbackKey));
  // Fragmented funds: balance is enough but split across too many small UTXOs.
  if (raw === ERR_TOO_MANY_INPUTS) return t("wallet.fundsFragmented");
  return raw;
};

const numericAmount = computed(() => {
  const n = parseFloat(amount.value);
  return isNaN(n) || n <= 0 ? 0 : n;
});

const total = computed(() => {
  if (fees.value === null || numericAmount.value <= 0) return 0;
  return feeDirection.value === "exclude"
    ? numericAmount.value + fees.value
    : numericAmount.value;
});

const canCalculate = computed(() => numericAmount.value > 0 && !feesLoading.value);
const canSend = computed(() => {
  if (fees.value === null || numericAmount.value <= 0 || sending.value) return false;
  if (walletStore.balance !== null && total.value > walletStore.balance) return false;
  return true;
});

const insufficientBalance = computed(() => {
  if (walletStore.balance === null || fees.value === null) return false;
  return total.value > walletStore.balance;
});

// Hint text explaining why button is disabled
const sendButtonHint = computed(() => {
  if (sending.value) return "";
  if (numericAmount.value <= 0) return t("wallet.enterAmount");
  if (fees.value === null) return t("wallet.calculateFirst");
  if (insufficientBalance.value) return t("wallet.insufficientBalance");
  return "";
});

const calculateFees = async () => {
  if (!canCalculate.value) return;
  error.value = "";
  retryAction.value = null;
  feesLoading.value = true;
  try {
    fees.value = await estimateFees(target.value.address, numericAmount.value, feeDirection.value);
  } catch (e) {
    console.error("[wallet] calculate fees failed:", e);
    error.value = friendlyError(e, "wallet.operationFailed");
    retryAction.value = calculateFees;
    fees.value = null;
  } finally {
    feesLoading.value = false;
  }
};

/** The payment to this person that is not settled. While nobody can tell what
 *  became of it, it takes the place of the form: there is no second one. */
const openPayment = computed(() =>
  props.show && !sending.value ? payments.openPaymentTo(target.value.address) : undefined);
const otherUnanswered = computed(() => payments.unanswered.filter((p) => p.receiver !== target.value.address));

const sentText = (payment: Payment): string =>
  t("wallet.sent", { amount: payment.amount, name: payment.receiverName });

/** Nothing has been paid: say why, and let the form offer the payment again. */
const showFailure = (e: unknown, retry: (() => void) | null) => {
  const reason = friendlyError(e, "wallet.transactionError");
  if (!props.show) {
    toast(reason, "error", 6000);
    return;
  }
  error.value = reason;
  retryAction.value = retry;
};

const handleSend = async () => {
  if (!canSend.value) return;
  const { address, name, roomId } = target.value;
  const typedAmount = numericAmount.value;
  sending.value = true;
  error.value = "";
  retryAction.value = null;

  let payment: Payment;
  try {
    payment = await sendTransfer({
      receiver: address,
      receiverName: name,
      amount: typedAmount,
      feeDirection: feeDirection.value,
      roomId,
      note: message.value || undefined,
    });
  } catch (e) {
    console.error("[wallet] send transfer failed:", e);
    showFailure(e, handleSend);
    return;
  } finally {
    sending.value = false;
  }

  // The money can be gone: from here on nothing may offer a new transfer.
  if (payment.state !== "sent") {
    if (!props.show) toast(t("wallet.unanswered", { amount: payment.amount, name }), "error", 6000);
    return;
  }
  if (!payment.announced) toast(t("wallet.sentWithoutMessage"), "info", 6000);
  // The message about the transfer says it if its chat is open, unless an
  // earlier payment has turned out to be the one that went through.
  else if (!payment.roomId || payment.roomId !== chatStore.activeRoomId || payment.amount !== typedAmount) {
    toast(sentText(payment), "success", 6000);
  }
  resetAndClose();
};

const ANSWERS: Partial<Record<PaymentAnswer, TranslationKey>> = {
  unknown: "wallet.notKnownYet",
  silent: "wallet.noAnswerAgain",
  "in-use": "wallet.coinsInUse",
};

/** Ask what became of a payment, or send the very same transaction once more. */
const settle = async ({ id }: Payment, action: "check" | "resend"): Promise<TranslationKey | null> => {
  try {
    const result = await payments[action](id);
    const payment = payments.byId(id);
    if (result === "sent" && payment) toast(sentText(payment), "success", 6000);
    return ANSWERS[result] ?? null;
  } catch (e) {
    console.error("[wallet] payment did not go through:", e);
    showFailure(e, null);
    return null;
  }
};

// It has gone through after all, perhaps found in the background: an empty form
// would be an invitation to pay again.
watch(() => openPayment.value?.id, (id, previousId) => {
  if (!id && previousId && props.show && payments.byId(previousId)?.state === "sent") resetAndClose();
});

const resetForm = () => {
  amount.value = "";
  message.value = "";
  feeDirection.value = "exclude";
  fees.value = null;
  error.value = "";
  retryAction.value = null;
};

/** A transfer still being sent keeps its form: closing only hides the dialog,
 *  and opening it again shows the same transfer instead of a second one. */
const resetAndClose = () => {
  if (!sending.value) resetForm();
  emit("close");
};

// Reset fees when amount or direction changes
watch([amount, feeDirection], () => {
  fees.value = null;
  error.value = "";
  retryAction.value = null;
});

watch(() => props.show, (shown) => {
  if (!shown) return;
  walletStore.refresh();
  if (sending.value) return;
  // The Android back button hides the dialog without resetAndClose.
  resetForm();
  target.value = openChat();
});

// The members and the display name of this chat can load after the dialog opened.
watch(() => [props.receiverAddress, props.receiverName] as const, ([address, name]) => {
  if (props.roomId !== target.value.roomId) return;
  if (!target.value.address) target.value.address = address;
  if (target.value.address === address) target.value.name = name;
});
</script>

<template>
  <Modal :show="show" initial-focus="first-focusable" @close="resetAndClose">
    <UnansweredPayment v-if="openPayment?.state === 'unanswered'" :payment="openPayment" :settle="settle" is-own />
    <div v-else class="flex flex-col gap-5">
      <!-- Header -->
      <div class="flex items-center gap-3">
        <div class="flex h-11 w-11 items-center justify-center rounded-full bg-color-bg-ac text-white">
          <svg width="22" height="22" viewBox="0 0 18 18" fill="currentColor">
            <path fill-rule="evenodd" clip-rule="evenodd" d="M17.2584 1.97869L15.182 0L12.7245 2.57886C11.5308 1.85218 10.1288 1.43362 8.62907 1.43362C7.32722 1.43362 6.09904 1.74902 5.01676 2.30756L2.81787 6.45386e-05L0.741455 1.97875L2.73903 4.07498C1.49651 5.46899 0.741455 7.30694 0.741455 9.32124C0.741455 11.1753 1.38114 12.8799 2.45184 14.2264L0.741455 16.0213L2.81787 18L4.61598 16.1131C5.79166 16.8092 7.1637 17.2088 8.62907 17.2088C10.2903 17.2088 11.8317 16.6953 13.1029 15.8182L15.182 18L17.2584 16.0213L15.1306 13.7884C16.0049 12.5184 16.5167 10.9796 16.5167 9.32124C16.5167 7.50123 15.9003 5.8252 14.8648 4.49052L17.2584 1.97869ZM3.5551 9.32124C3.5551 12.1235 5.82679 14.3952 8.62907 14.3952C11.4313 14.3952 13.703 12.1235 13.703 9.32124C13.703 6.51896 11.4313 4.24727 8.62907 4.24727C5.82679 4.24727 3.5551 6.51896 3.5551 9.32124Z" />
          </svg>
        </div>
        <div class="min-w-0 flex-1">
          <h3 class="text-base font-semibold text-text-color">{{ t("wallet.sendPkoin") }}</h3>
          <p class="truncate text-xs text-text-on-main-bg-color">{{ target.name }}</p>
        </div>
        <!-- Balance badge -->
        <div v-if="walletStore.balance !== null" class="shrink-0 rounded-lg bg-neutral-grad-0 px-2.5 py-1">
          <span class="text-[10px] uppercase text-text-on-main-bg-color">{{ t("wallet.balance") }}</span>
          <div class="text-sm font-bold text-text-color">{{ formatPkoin(walletStore.balance) }} <span class="text-[10px] font-normal text-text-on-main-bg-color">PKOIN</span></div>
        </div>
      </div>

      <UnansweredPayment v-for="payment in otherUnanswered" :key="payment.id" :payment="payment" :settle="settle" />
      <p v-if="openPayment" role="status" class="rounded-xl bg-neutral-grad-0/40 px-4 py-3 text-xs text-text-on-main-bg-color">
        {{ t("wallet.released", { amount: openPayment.amount }) }}
      </p>

      <!-- Amount input -->
      <div>
        <label class="mb-1.5 block text-xs font-medium text-text-on-main-bg-color">{{ t("wallet.amount") }}</label>
        <div class="flex items-center gap-2 rounded-xl border-2 px-3 py-2.5 transition-colors" :class="insufficientBalance ? 'border-color-bad' : 'border-neutral-grad-0 focus-within:border-color-bg-ac'">
          <input
            autocomplete="off"
            v-model="amount"
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            class="flex-1 bg-transparent text-lg font-semibold text-text-color outline-none placeholder:text-neutral-grad-2 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span class="text-sm font-bold text-text-on-main-bg-color">PKOIN</span>
        </div>
        <p v-if="insufficientBalance" class="mt-1 text-xs text-color-bad">{{ t("wallet.insufficientBalance") }}</p>
      </div>

      <!-- Message input: the note travels in the chat message -->
      <div v-if="target.roomId">
        <label class="mb-1.5 block text-xs font-medium text-text-on-main-bg-color">{{ t("wallet.message") }}</label>
        <input
          autocomplete="off"
          v-model="message"
          type="text"
          maxlength="200"
          :placeholder="t('wallet.message')"
          class="w-full rounded-xl border-2 border-neutral-grad-0 bg-transparent px-3 py-2.5 text-sm text-text-color outline-none placeholder:text-neutral-grad-2 focus:border-color-bg-ac"
        />
      </div>

      <!-- Fee direction toggle -->
      <div class="flex gap-2">
        <button
          class="flex-1 rounded-xl border-2 px-3 py-2 text-xs font-medium transition-colors"
          :class="feeDirection === 'exclude' ? 'border-color-bg-ac bg-color-bg-ac/10 text-color-bg-ac' : 'border-neutral-grad-0 text-text-on-main-bg-color hover:bg-neutral-grad-0/50'"
          @click="feeDirection = 'exclude'"
        >
          {{ t("wallet.senderPaysFees") }}
        </button>
        <button
          class="flex-1 rounded-xl border-2 px-3 py-2 text-xs font-medium transition-colors"
          :class="feeDirection === 'include' ? 'border-color-bg-ac bg-color-bg-ac/10 text-color-bg-ac' : 'border-neutral-grad-0 text-text-on-main-bg-color hover:bg-neutral-grad-0/50'"
          @click="feeDirection = 'include'"
        >
          {{ t("wallet.receiverPaysFees") }}
        </button>
      </div>

      <!-- Fee summary (appears after calculation) -->
      <div class="fee-reveal-grid" :class="{ 'fee-reveal-grid--open': fees !== null }">
        <div class="fee-reveal-grid-inner">
          <div class="rounded-xl bg-neutral-grad-0/40 px-4 py-3">
            <div class="flex justify-between text-sm">
              <span class="text-text-on-main-bg-color">{{ t("wallet.fees") }}</span>
              <span class="font-medium text-text-color">{{ fees?.toFixed(4) }} PKOIN</span>
            </div>
            <div class="mt-2 flex justify-between border-t border-neutral-grad-0 pt-2 text-sm">
              <span class="font-medium text-text-on-main-bg-color">{{ t("wallet.total") }}</span>
              <span class="text-base font-bold text-text-color">{{ total.toFixed(4) }} PKOIN</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Error -->
      <div v-if="error" class="flex items-center justify-between gap-3 rounded-lg bg-color-bad/10 px-3 py-2">
        <p class="text-xs font-medium text-color-bad">{{ error }}</p>
        <button
          v-if="retryAction"
          type="button"
          :disabled="sending || feesLoading"
          class="shrink-0 rounded-md bg-color-bad/15 px-2.5 py-1 text-xs font-semibold text-color-bad transition-opacity hover:opacity-80 disabled:opacity-50"
          @click="retryAction()"
        >
          {{ t("wallet.retry") }}
        </button>
      </div>

      <!-- Action buttons -->
      <div class="flex flex-col gap-2">
        <!-- Step 1: Calculate fees (shown when fees not yet calculated) -->
        <button
          v-if="fees === null"
          :disabled="!canCalculate"
          class="relative w-full rounded-xl px-4 py-3 text-sm font-semibold transition-all"
          :class="canCalculate
            ? 'bg-neutral-grad-0 text-text-color hover:bg-neutral-grad-2/30 cursor-pointer'
            : 'bg-neutral-grad-0 text-text-on-main-bg-color opacity-50 cursor-not-allowed'"
          @click="calculateFees"
        >
          <span v-if="feesLoading" class="inline-flex items-center gap-2">
            <span class="contain-strict inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
            {{ t("wallet.calculateFees") }}
          </span>
          <span v-else>{{ t("wallet.calculateFees") }}</span>
        </button>

        <!-- Step 2: Send button (shown after fees calculated) -->
        <button
          :disabled="!canSend"
          class="relative w-full rounded-xl px-4 py-3 text-sm font-bold transition-all"
          :class="canSend
            ? 'bg-color-bg-ac text-white hover:opacity-90 cursor-pointer'
            : fees !== null
              ? 'bg-color-bg-ac text-white opacity-40 cursor-not-allowed'
              : 'bg-neutral-grad-0 text-text-on-main-bg-color opacity-40 cursor-not-allowed'"
          @click="handleSend"
        >
          <span v-if="sending" class="inline-flex items-center gap-2">
            <span class="contain-strict inline-block h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
            {{ t("wallet.send") }}
          </span>
          <span v-else>{{ t("wallet.send") }} {{ numericAmount > 0 && fees !== null ? `${numericAmount} PKOIN` : '' }}</span>
        </button>

        <!-- Hint for why button is disabled -->
        <p v-if="sendButtonHint" class="text-center text-[11px] text-text-on-main-bg-color">
          {{ sendButtonHint }}
        </p>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.fee-reveal-grid {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.25s ease, opacity 0.25s ease;
  opacity: 0;
}
.fee-reveal-grid--open {
  grid-template-rows: 1fr;
  opacity: 1;
}
.fee-reveal-grid-inner {
  min-height: 0;
  overflow: hidden;
}
</style>
