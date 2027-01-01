<script setup lang="ts">
/** Setting, changing or removing a PIN, step by step. */
import { useAuthStore } from "@/entities/auth";
import { useUserStore } from "@/entities/user/model";
import { appLocked } from "@/shared/lib/app-lock";
import { parseVaultFile, type PinInput } from "@/shared/lib/vault/vault-format";
import { VAULT_KEY } from "@/shared/lib/vault/vault-keys";
import Avatar from "@/shared/ui/avatar/Avatar.vue";
import Modal from "@/shared/ui/modal/Modal.vue";
import { usePinTask, type PinTask } from "../model/use-pin-task";
import KeyCheckStep from "./KeyCheckStep.vue";
import PinEntry from "./PinEntry.vue";

const props = defineProps<{ task: PinTask }>();
const emit = defineEmits<{ close: []; done: [] }>();

const { t } = useI18n();
const authStore = useAuthStore();
const userStore = useUserStore();

const entry = ref<InstanceType<typeof PinEntry>>();
const { step, isBusy, isWaiting, error, submit, keysConfirmed, chooseAccount } =
  usePinTask(props.task, () => emit("done"));

/** The current PIN is asked for as on the lock screen; a new one starts with digits. */
const currentInput = parseVaultFile(localStorage.getItem(VAULT_KEY))?.pin ?? "digits6";
const newInput = ref<PinInput>("digits6");
const input = computed(() => (step.value === "current" ? currentInput : newInput.value));

const title = computed(() => {
  switch (step.value) {
    case "current": return t(props.task.startsWith("account") ? "pin.currentMain" : "pin.current");
    case "new": return t(props.task === "account" ? "pin.newAccount" : "pin.new");
    default: return t("pin.repeat");
  }
});
const hint = computed(() => {
  if (isBusy.value && props.task === "set") return t("pin.working");
  return step.value === "new" ? t("pin.newHint") : undefined;
});

async function onPin(pin: string): Promise<void> {
  const { isWrong } = await submit(pin);
  entry.value?.reset({ wrong: isWrong });
}

function close(): void {
  // What has begun cannot be taken back halfway; it takes a second or two.
  if (!isBusy.value) emit("close");
}
// Two number pads at once would both take what is typed on a keyboard.
watch(appLocked, (locked) => { if (locked) emit("close"); });

const nameOf = (address: string): string => userStore.getUser(address)?.name || address;
</script>

<template>
  <Modal show :aria-label="t('settings.pin')" initial-focus="dialog" @close="close">
    <KeyCheckStep v-if="step === 'keys'" @done="keysConfirmed" />

    <div v-else-if="step === 'account'" data-testid="pin-account-choice">
      <h2 class="text-lg font-semibold text-text-color">{{ t("pin.chooseAccount") }}</h2>
      <ul class="mt-3">
        <li v-for="session in authStore.sessions" :key="session.address">
          <button
            type="button"
            class="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors hover:bg-neutral-grad-0"
            :data-testid="`pin-account-${session.address}`"
            @click="chooseAccount(session.address)"
          >
            <Avatar :src="userStore.getUser(session.address)?.image" :name="nameOf(session.address)" size="md" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-text-color">{{ nameOf(session.address) }}</span>
              <span class="block truncate text-xs text-text-on-main-bg-color">{{ session.address }}</span>
            </span>
          </button>
        </li>
      </ul>
    </div>

    <div v-else class="flex flex-col items-center">
      <p
        v-if="task === 'off'"
        class="mb-4 max-w-sm rounded-xl border border-color-star-yellow/40 bg-color-star-yellow/5 p-3 text-sm leading-relaxed text-text-color"
      >
        {{ t("pin.turnOffText") }}
      </p>
      <PinEntry
        ref="entry"
        :title="title"
        :hint="hint"
        :error="error"
        :input="input"
        :busy="isBusy"
        :disabled="isWaiting && step === 'current'"
        @submit="onPin"
      >
        <!-- Out of sight, not gone, while the new PIN is repeated: the number pad must not move. -->
        <template v-if="step !== 'current'" #footer>
          <button
            type="button"
            class="min-h-tap rounded-lg px-4 py-2 text-sm text-color-txt-ac"
            :class="{ invisible: step === 'repeat' }"
            data-testid="pin-input-kind"
            @click="newInput = newInput === 'digits6' ? 'any' : 'digits6'"
          >
            {{ t(newInput === "digits6" ? "pin.useLetters" : "pin.useDigits") }}
          </button>
        </template>
      </PinEntry>
    </div>
  </Modal>
</template>
