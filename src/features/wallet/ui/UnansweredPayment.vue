<script setup lang="ts">
/** A payment that may or may not have gone through. Offers to ask again and,
 *  to the person it goes to, to send the very same transaction once more. */
import type { TranslationKey } from "@/shared/lib/i18n";
import type { Payment } from "../lib/payment-db";

const props = defineProps<{
  payment: Payment;
  /** The dialog is about the same person, who cannot get a new payment now. */
  isOwn?: boolean;
  /** Resolves with what to say about it, or null when it is settled. */
  settle: (payment: Payment, action: "check" | "resend") => Promise<TranslationKey | null>;
}>();

const { t } = useI18n();
const running = ref<"check" | "resend" | null>(null);
const answer = ref<TranslationKey | null>(null);

const run = async (action: "check" | "resend") => {
  running.value = action;
  answer.value = null;
  answer.value = await props.settle(props.payment, action);
  running.value = null;
};
</script>

<template>
  <div role="status" class="flex flex-col gap-3" :class="isOwn ? '' : 'rounded-xl bg-neutral-grad-0/40 px-4 py-3'">
    <h3 v-if="isOwn" class="text-base font-semibold text-text-color">{{ t("wallet.sendPkoin") }}</h3>
    <p class="text-sm font-medium text-text-color">
      {{ t("wallet.unanswered", { amount: payment.amount, name: payment.receiverName }) }}
    </p>
    <p class="text-xs text-text-on-main-bg-color">
      {{ t(isOwn ? "wallet.unansweredHelp" : "wallet.unansweredOther") }}
    </p>
    <p v-if="answer" class="text-xs font-medium text-color-bad">{{ t(answer) }}</p>
    <div class="flex flex-wrap gap-2">
      <button
        v-for="action in isOwn ? (['check', 'resend'] as const) : (['check'] as const)"
        :key="action"
        type="button"
        :disabled="running !== null"
        class="flex-1 rounded-xl bg-neutral-grad-0 px-4 py-2.5 text-sm font-semibold text-text-color transition-colors hover:bg-neutral-grad-2/30 disabled:opacity-50"
        @click="run(action)"
      >
        <span
          v-if="running === action"
          class="contain-strict mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent align-middle"
        />
        {{ t(action === "check" ? "wallet.check" : "wallet.sendSameAgain") }}
      </button>
    </div>
  </div>
</template>
