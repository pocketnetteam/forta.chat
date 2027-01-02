<script setup lang="ts">
import { isAndroid } from "@/shared/lib/platform";
import { eraseDevice } from "../lib/erase-device";

interface Props {
  title: string;
  /** Why the PIN does not help any more, when it was not forgotten. */
  reason?: string;
}

defineProps<Props>();
const emit = defineEmits<{ back: [] }>();
const { t } = useI18n();

const isConfirming = ref(false);
const isErasing = ref(false);

async function erase(): Promise<void> {
  if (isErasing.value) return;
  isErasing.value = true;
  try {
    await eraseDevice();
  } catch (error) {
    console.warn("[app-lock] erasing failed:", error instanceof Error ? error.name : "error");
    isErasing.value = false;
  }
}
</script>

<template>
  <div class="flex w-full max-w-sm flex-col gap-3" data-testid="pin-forgotten">
    <h2 class="text-lg font-semibold text-text-color">{{ title }}</h2>
    <p v-if="reason" class="text-sm leading-relaxed text-text-color">{{ reason }}</p>
    <p class="text-sm leading-relaxed text-text-color">{{ t("pin.forgotText") }}</p>
    <p class="text-sm leading-relaxed text-text-on-main-bg-color">{{ t("pin.forgotKept") }}</p>
    <p class="rounded-xl border border-color-bad/40 bg-color-bad/5 p-3 text-sm leading-relaxed text-text-color">
      {{ t("pin.forgotNoKey") }}
    </p>

    <div v-if="isConfirming" class="mt-2 flex flex-col gap-3" role="alertdialog" :aria-label="t('pin.eraseConfirm')">
      <p class="text-sm font-medium text-text-color">
        {{ t("pin.eraseConfirm") }}
        <span v-if="isAndroid">{{ t("pin.eraseCloses") }}</span>
      </p>
      <div class="flex flex-wrap gap-3">
        <button
          type="button"
          :disabled="isErasing"
          class="min-h-tap flex-1 rounded-xl bg-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-text-color disabled:opacity-50"
          @click="isConfirming = false"
        >
          {{ t("common.cancel") }}
        </button>
        <button
          type="button"
          :disabled="isErasing"
          class="min-h-tap flex-1 rounded-xl bg-color-bad px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"
          data-testid="pin-erase-yes"
          @click="erase"
        >
          {{ isErasing ? t("pin.erasing") : t("pin.eraseYes") }}
        </button>
      </div>
    </div>
    <div v-else class="mt-2 flex flex-col gap-2">
      <button
        type="button"
        class="min-h-tap rounded-xl px-4 py-2.5 text-sm font-medium text-color-bad hover:bg-neutral-grad-0"
        data-testid="pin-erase"
        @click="isConfirming = true"
      >
        {{ t("pin.erase") }}
      </button>
      <button
        type="button"
        class="min-h-tap rounded-xl bg-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-text-color"
        data-testid="pin-back"
        @click="emit('back')"
      >
        {{ t("pin.back") }}
      </button>
    </div>
  </div>
</template>
