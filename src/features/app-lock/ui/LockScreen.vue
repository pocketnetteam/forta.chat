<script setup lang="ts">
import { parseVaultFile, type PinInput } from "@/shared/lib/vault/vault-format";
import { VAULT_KEY } from "@/shared/lib/vault/vault-keys";
import { enterPin, isAskedAgain, isCallWaiting, pinAttempts, type PinResult } from "../model/app-lock";
import { usePinWait } from "../model/use-pin-wait";
import ForgottenPin from "./ForgottenPin.vue";
import PinEntry from "./PinEntry.vue";

const emit = defineEmits<{ opened: [] }>();
const { t } = useI18n();

const entry = ref<InstanceType<typeof PinEntry>>();
const readInput = (): PinInput => parseVaultFile(localStorage.getItem(VAULT_KEY))?.pin ?? "any";
const input = ref(readInput());
const isBusy = ref(false);
const isForgotten = ref(false);
const message = ref("");
const brokenReason = ref("");
/** Checks in a row that came to no answer. */
let failures = 0;
const MAX_FAILURES = 3;
const { start: startWait, isWaiting, timeLeft } = usePinWait();

const title = computed(() => {
  if (isCallWaiting.value) return t("pin.enterForCall");
  return t(isAskedAgain.value ? "pin.enterAgain" : "pin.enter");
});
const error = computed(() => (isWaiting.value ? t("pin.wait", { time: timeLeft.value }) : message.value));

/** Another tab has changed the PIN, or removed it. */
function onStorage(event: StorageEvent): void {
  if (event.key !== VAULT_KEY && event.key !== null) return;
  if (localStorage.getItem(VAULT_KEY) === null) location.reload();
  else input.value = readInput();
}

onMounted(async () => {
  window.addEventListener("storage", onStorage);
  startWait(await pinAttempts.wait().catch(() => 0));
});
onBeforeUnmount(() => window.removeEventListener("storage", onStorage));

function show(result: PinResult): void {
  switch (result.kind) {
    case "opened":
      emit("opened");
      return;
    case "restarting":
      return; // stays busy until the page is gone
    case "in-call":
      message.value = t("pin.inCall");
      break;
    case "broken":
      if (result.reason === "gone") return location.reload(); // removed elsewhere: a normal start
      brokenReason.value = t(result.reason === "device-key-lost" ? "pin.brokenKey" : "pin.brokenData");
      break;
    case "wrong":
      message.value = t("pin.wrong");
      startWait(result.waitMs);
      break;
    case "wait":
      startWait(result.waitMs);
  }
  isBusy.value = false;
  entry.value?.reset({ wrong: result.kind === "wrong" });
}

/** The secure hardware does not answer, for example. Trying for ever is no way out. */
function showFailure(cause: unknown): void {
  console.warn("[app-lock] a PIN could not be checked:", cause instanceof Error ? cause.name : "error");
  failures++;
  if (failures < MAX_FAILURES) message.value = t("pin.checkFailed");
  else {
    failures = 0;
    brokenReason.value = t("pin.brokenCheck");
  }
  isBusy.value = false;
  entry.value?.reset();
}

async function onPin(pin: string): Promise<void> {
  if (isBusy.value) return;
  isBusy.value = true;
  message.value = "";
  try {
    show(await enterPin(pin));
    failures = 0;
  } catch (cause) {
    showFailure(cause);
  }
}
</script>

<template>
  <main
    class="lock-screen flex h-full w-full flex-col overflow-y-auto bg-background-total-theme text-text-color safe-all"
    data-testid="lock-screen"
  >
    <slot name="top" />
    <div class="m-auto flex w-full max-w-2xl flex-col items-center px-6 py-6">
      <ForgottenPin
        v-if="isForgotten || brokenReason"
        :title="brokenReason ? t('pin.brokenTitle') : t('pin.forgot')"
        :reason="brokenReason"
        @back="isForgotten = false; brokenReason = ''"
      />
      <template v-else>
        <img src="/forta-icon.png" alt="" class="lock-logo mb-4 h-14 w-14 rounded-2xl" />
        <PinEntry
          ref="entry"
          :title="title"
          :error="error"
          :input="input"
          :busy="isBusy"
          :disabled="isWaiting"
          @submit="onPin"
        >
          <template #footer>
            <button
              type="button"
              class="min-h-tap rounded-lg px-4 py-2 text-sm text-color-txt-ac"
              data-testid="pin-forgot"
              @click="isForgotten = true"
            >
              {{ t("pin.forgot") }}
            </button>
          </template>
        </PinEntry>
      </template>
    </div>
  </main>
</template>

<style scoped>
@media (max-height: 620px) {
  .lock-logo { display: none; }
}
</style>
