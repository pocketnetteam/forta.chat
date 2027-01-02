<script setup lang="ts">
import { computed } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useConnectivity } from "@/shared/lib/connectivity";
import { useI18n, type TranslationKey } from "@/shared/lib/i18n";
import Button from "@/shared/ui/button/Button.vue";
import Spinner from "@/shared/ui/spinner/Spinner.vue";
import type { PairingFailure, PairingPhase, PairingSession } from "../model/pairing-session";
import { useAccountLookup } from "../model/use-account-lookup";
import AccountLine from "./AccountLine.vue";
import QrScreen from "./QrScreen.vue";

const props = defineProps<{ session: PairingSession }>();
const emit = defineEmits<{ back: []; scan: []; openChat: [roomId: string] }>();

const { t } = useI18n();
const auth = useAuthStore();
const { isOnline } = useConnectivity();
const view = computed(() => props.session.view);
const account = useAccountLookup(props.session.view.computer);

const HEADINGS: Record<PairingPhase, TranslationKey> = {
  confirm: "pairing.question",
  chat: "pairing.progress",
  sending: "pairing.progress",
  waiting: "pairing.progress",
  connected: "system.bastywinConnected",
  failed: "pairing.failed",
};

const FAILURES: Record<PairingFailure, TranslationKey> = {
  expired: "pairing.failExpired",
  late: "pairing.failLate",
  refused: "pairing.failRefused",
  used: "pairing.failUsed",
  wrong: "pairing.failWrong",
  other: "pairing.failOther",
  ownAccount: "pairing.failOwnAccount",
  noChat: "pairing.failNoChat",
  notSent: "pairing.failNotSent",
  left: "pairing.failLeft",
  noAnswer: "pairing.failNoAnswer",
};
const needsNewCode = computed(() =>
  !!view.value.failure && view.value.failure !== "ownAccount" && !view.value.canRepeat);

/** Why the person cannot agree yet. */
const obstacle = computed<TranslationKey | null>(() => {
  if (!isOnline.value) return "pairing.noNetwork";
  if (account.value === "missing") return "pairing.accountMissing";
  if (account.value === "deleted") return "pairing.accountDeleted";
  return auth.matrixReady ? null : "pairing.chatServer";
});
const accountNote = computed<TranslationKey | null>(() =>
  obstacle.value ?? (account.value === "unavailable" ? "pairing.accountUnavailable" : null));

const STEPS: { phase: PairingPhase; text: TranslationKey }[] = [
  { phase: "chat", text: "pairing.stepChat" },
  { phase: "sending", text: "pairing.stepCode" },
  { phase: "waiting", text: "pairing.stepAllow" },
];
const currentStep = computed(() => STEPS.findIndex((step) => step.phase === view.value.phase));

/** What the current step waits for. */
const hint = computed<TranslationKey | null>(() => {
  const { phase, waitsForKeys, isSlow, isComputerHere } = view.value;
  if (!isOnline.value) return phase === "waiting" ? "pairing.noNetwork" : "pairing.hintOffline";
  if (phase === "sending" && waitsForKeys) return "pairing.hintKeys";
  if (phase === "waiting") return isComputerHere || !isSlow ? "pairing.hintAllow" : "pairing.hintAbsent";
  return isSlow ? "pairing.hintSlow" : null;
});

/** One sentence for a screen reader whenever something changes. */
const announcement = computed(() => {
  const { phase, failure, sentence } = view.value;
  if (phase === "confirm") return "";
  if (phase === "failed") return [t("pairing.failed"), t(FAILURES[failure ?? "other"]), sentence].join(". ");
  if (phase === "connected") return t("system.bastywinConnected");
  return [t(STEPS[currentStep.value].text), hint.value ? t(hint.value) : ""].join(". ");
});
</script>

<template>
  <QrScreen :title="t('pairing.title')" @back="emit('back')">
    <p role="status" class="sr-only">{{ announcement }}</p>

    <div class="flex flex-col items-center gap-3 pb-5 pt-1 text-center">
      <div
        class="flex h-16 w-16 items-center justify-center rounded-full text-white low:hidden"
        :class="{
          'bg-color-good': view.phase === 'connected',
          'bg-color-bad': view.phase === 'failed',
          'bg-color-bg-ac': view.phase !== 'connected' && view.phase !== 'failed',
        }"
      >
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path v-if="view.phase === 'connected'" d="M5 12.5l4.5 4.5L19 7.5" />
          <path v-else-if="view.phase === 'failed'" d="M12 7v6m0 4h.01" />
          <path v-else d="M4 5h16v11H4zM2 20h20M9 20l.5-4m5.5 4l-.5-4" />
        </svg>
      </div>
      <h2 class="text-xl font-semibold text-text-color">{{ t(HEADINGS[view.phase]) }}</h2>
    </div>

    <template v-if="view.phase === 'confirm'">
      <h3 class="pb-2 text-sm font-medium text-text-on-main-bg-color">{{ t("pairing.computerAccount") }}</h3>
      <AccountLine :address="view.computer" :is-loading="account === 'loading'" />
      <p
        v-if="accountNote"
        role="status"
        class="px-1 pt-2 text-sm leading-relaxed"
        :class="accountNote === 'pairing.chatServer' ? 'text-text-on-main-bg-color' : 'text-color-bad'"
      >
        {{ t(accountNote) }}
      </p>

      <ul class="flex list-disc flex-col gap-2 py-4 pl-5 text-sm leading-relaxed text-text-color marker:text-text-on-main-bg-color">
        <li>{{ t("pairing.readsChat") }}</li>
        <li>{{ t("pairing.noAccess") }}</li>
        <li>{{ t("pairing.replaces") }}</li>
      </ul>
    </template>

    <ol v-else-if="currentStep >= 0" class="flex flex-col gap-3 pb-4">
      <li
        v-for="(step, index) in STEPS"
        :key="step.phase"
        :aria-current="index === currentStep ? 'step' : undefined"
        class="flex items-center gap-3 text-base"
        :class="index > currentStep ? 'text-text-on-main-bg-color' : 'text-text-color'"
      >
        <span class="flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true">
          <svg v-if="index < currentStep" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="text-color-bg-ac">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
          <Spinner v-else-if="index === currentStep" size="sm" />
          <span v-else class="h-2 w-2 rounded-full bg-neutral-grad-2" />
        </span>
        <span :class="{ 'font-medium': index === currentStep }">{{ t(step.text) }}</span>
      </li>
      <li v-if="hint" class="list-none pl-9 text-sm leading-relaxed text-text-on-main-bg-color">{{ t(hint) }}</li>
    </ol>

    <div v-else class="flex flex-col gap-3 pb-4 text-center text-base leading-relaxed">
      <p v-if="view.phase === 'connected'">{{ t("pairing.connectedHint") }}</p>
      <p v-else>{{ t(FAILURES[view.failure ?? "other"]) }}</p>
      <blockquote v-if="view.sentence" class="rounded-xl bg-neutral-grad-0 px-4 py-3 text-left text-sm">
        <p class="pb-1 text-xs text-text-on-main-bg-color">{{ t("pairing.computerSays") }}</p>
        <p dir="auto" class="break-words">{{ view.sentence }}</p>
      </blockquote>
      <p v-if="needsNewCode" class="text-sm text-text-on-main-bg-color">{{ t("pairing.newCode") }}</p>
    </div>

    <!-- Bastywin's question on the computer shows the same: the person can compare. -->
    <template v-if="(view.phase === 'confirm' || currentStep >= 0) && auth.address">
      <h3 class="pb-2 text-sm font-medium text-text-on-main-bg-color">{{ t("pairing.ownAccount") }}</h3>
      <AccountLine :address="auth.address" />
      <p class="px-1 pt-2 text-sm leading-relaxed text-text-on-main-bg-color">{{ t("pairing.compare") }}</p>
    </template>

    <template #footer>
      <template v-if="view.phase === 'confirm'">
        <p class="pb-1 text-center text-sm font-medium leading-relaxed text-text-color">{{ t("pairing.warning") }}</p>
        <div class="flex flex-wrap gap-2 [&>button]:min-w-max [&>button]:flex-[1_1_40%]">
          <Button size="lg" variant="secondary" @click="emit('back')">{{ t("common.cancel") }}</Button>
          <Button size="lg" :disabled="!!obstacle || account === 'loading'" @click="session.confirm()">{{ t("pairing.connect") }}</Button>
        </div>
      </template>
      <template v-else-if="view.phase === 'connected'">
        <Button v-if="view.roomId" size="lg" @click="emit('openChat', view.roomId)">{{ t("pairing.openChat") }}</Button>
        <Button size="lg" variant="ghost" @click="emit('back')">{{ t("common.close") }}</Button>
      </template>
      <template v-else-if="view.canRepeat">
        <Button size="lg" @click="session.repeat()">{{ t("pairing.tryAgain") }}</Button>
        <Button size="lg" variant="ghost" @click="emit('back')">{{ t("common.close") }}</Button>
      </template>
      <template v-else-if="needsNewCode">
        <Button size="lg" @click="emit('scan')">{{ t("pairing.scanNewCode") }}</Button>
        <Button size="lg" variant="ghost" @click="emit('back')">{{ t("common.close") }}</Button>
      </template>
      <Button v-else size="lg" variant="secondary" @click="emit('back')">
        {{ t(view.phase === "chat" || view.phase === "sending" ? "common.cancel" : "common.close") }}
      </Button>
    </template>
  </QrScreen>
</template>
