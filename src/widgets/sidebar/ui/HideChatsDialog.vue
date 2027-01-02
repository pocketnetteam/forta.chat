<script setup lang="ts">
/** The first chat is to be hidden and there is no PIN: what hiding is worth then, and a way to have one. */
import { chatsToHide, hideNow } from "@/features/hidden-chats";
import { isCryptoAvailable } from "@/shared/lib/vault/crypto";
import Modal from "@/shared/ui/modal/Modal.vue";

const props = defineProps<{ roomIds: string[] }>();
const PinDialog = defineAsyncComponent(async () => (await import("@/features/app-lock")).PinDialog);

const { t } = useI18n();
const isSettingPin = ref(false);
const cancel = (): void => { chatsToHide.value = null; };
const hide = (): void => hideNow(props.roomIds);
</script>

<template>
  <PinDialog v-if="isSettingPin" task="set" @close="cancel" @done="hide" />
  <Modal v-else show :aria-label="t('hiddenChats.askTitle')" @close="cancel">
    <div data-testid="hide-without-pin">
      <h2 class="pr-8 text-lg font-semibold text-text-color">{{ t("hiddenChats.askTitle") }}</h2>
      <p class="mt-2 text-sm leading-relaxed text-text-on-main-bg-color">{{ t("hiddenChats.askText") }}</p>
      <div class="mt-5 space-y-2">
        <button
          v-if="isCryptoAvailable()"
          type="button"
          class="min-h-tap w-full rounded-xl bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color transition-opacity hover:opacity-90"
          data-testid="hide-set-pin"
          @click="isSettingPin = true"
        >
          {{ t("pin.set") }}
        </button>
        <button
          type="button"
          class="min-h-tap w-full rounded-xl border border-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
          data-testid="hide-anyway"
          @click="hide"
        >
          {{ t("hiddenChats.askAnyway") }}
        </button>
        <button
          type="button"
          class="min-h-tap w-full rounded-xl px-4 py-2.5 text-sm font-medium text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
          @click="cancel"
        >
          {{ t("common.cancel") }}
        </button>
      </div>
    </div>
  </Modal>
</template>
