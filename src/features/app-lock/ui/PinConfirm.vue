<script setup lang="ts">
/** The current PIN once more, before something is shown that needs it. */
import { notePinEntry, type PinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import { parseVaultFile } from "@/shared/lib/vault/vault-format";
import { VAULT_KEY } from "@/shared/lib/vault/vault-keys";
import Modal from "@/shared/ui/modal/Modal.vue";
import { checkPin } from "../model/pin-manager";
import { usePinWait } from "../model/use-pin-wait";
import PinEntry from "./PinEntry.vue";

const props = defineProps<{ prompt: PinPrompt }>();

const { t } = useI18n();
const entry = ref<InstanceType<typeof PinEntry>>();
const input = parseVaultFile(localStorage.getItem(VAULT_KEY))?.pin ?? "digits6";
const isBusy = ref(false);
const message = ref("");
const { start: startWait, isWaiting, timeLeft } = usePinWait();
const error = computed(() => (isWaiting.value ? t("pin.wait", { time: timeLeft.value }) : message.value));

async function onPin(pin: string): Promise<void> {
  if (isBusy.value) return;
  isBusy.value = true;
  message.value = "";
  let isWrong = false;
  try {
    const result = await checkPin(pin);
    if (result.kind === "done") {
      notePinEntry();
      return props.prompt.answer(true);
    }
    isWrong = result.kind === "wrong";
    if (isWrong) message.value = t("pin.wrong");
    if ("waitMs" in result) startWait(result.waitMs);
  } catch (cause) {
    console.warn("[app-lock] a PIN could not be checked:", cause instanceof Error ? cause.name : "error");
    message.value = t("pin.checkFailed");
  } finally {
    isBusy.value = false;
  }
  entry.value?.reset({ wrong: isWrong });
}
</script>

<template>
  <Modal show :aria-label="prompt.title" initial-focus="dialog" @close="prompt.answer(false)">
    <div class="flex flex-col items-center" data-testid="pin-confirm">
      <PinEntry
        ref="entry"
        :title="prompt.title"
        :error="error"
        :input="input"
        :busy="isBusy"
        :disabled="isWaiting"
        @submit="onPin"
      />
    </div>
  </Modal>
</template>
