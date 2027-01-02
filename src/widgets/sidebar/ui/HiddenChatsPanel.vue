<script setup lang="ts">
/**
 * The folder of hidden chats, in place of the list. It is open as long as it is
 * here: whatever takes it off the screen, another tab or another page, closes it.
 */
import { ContactList } from "@/features/contacts";
import { HiddenChatsSettings } from "@/features/hidden-chats";
import { SelectionBar, useSelectionStore, type SelectionAction } from "@/features/selection";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import { setHiddenFolderOpen } from "@/shared/lib/hidden-chats";
import { useToast } from "@/shared/lib/use-toast";
import { isVaultOn, vaultRevision } from "@/shared/lib/vault";
import { isCryptoAvailable } from "@/shared/lib/vault/crypto";

const emit = defineEmits<{ selectRoom: []; action: [type: SelectionAction] }>();
const PinDialog = defineAsyncComponent(async () => (await import("@/features/app-lock")).PinDialog);

const { t } = useI18n();
const { toast } = useToast();
const selectionStore = useSelectionStore();

const backRef = ref<HTMLButtonElement>();
const isSettingsOpen = ref(false);
const isSettingPin = ref(false);
const hasPin = computed(() => {
  void vaultRevision.value;
  return isVaultOn();
});

const close = (): void => setHiddenFolderOpen(false);
onMounted(() => backRef.value?.focus({ preventScroll: true }));
onBeforeUnmount(() => {
  selectionStore.deactivate();
  close();
});

useAndroidBackHandler("hidden-chats", 58, () => {
  close();
  return true;
});

function onPinSet(): void {
  isSettingPin.value = false;
  toast(t("pin.doneSet"), "success");
}
</script>

<template>
  <section class="flex flex-col bg-chat-sidebar" :aria-label="t('hiddenChats.title')" data-testid="hidden-chats">
    <SelectionBar
      v-if="selectionStore.isSelectionMode"
      :count="selectionStore.count"
      hidden-chats
      class="shrink-0"
      @cancel="selectionStore.deactivate()"
      @action="emit('action', $event)"
    />
    <div v-else class="flex h-14 shrink-0 items-center gap-1 border-b border-neutral-grad-0 px-1">
      <button
        ref="backRef"
        type="button"
        class="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
        :aria-label="t('hiddenChats.close')"
        data-testid="hidden-chats-back"
        @click="close"
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
      <h2 class="min-w-0 flex-1 truncate text-base font-semibold text-text-color">{{ t("hiddenChats.title") }}</h2>
      <button
        type="button"
        class="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
        :title="t('hiddenChats.settings')"
        :aria-label="t('hiddenChats.settings')"
        data-testid="hidden-chats-gear"
        @click="isSettingsOpen = true"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.8 1.17V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-2.8-1.17l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 3.09 14H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 7.2l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 10 3.09V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 2.8 1.17l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 20.91 10H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
    </div>

    <div v-if="!hasPin" class="shrink-0 bg-color-star-yellow/10 px-4 py-3 text-sm text-text-color" data-testid="hidden-chats-unprotected">
      <p>{{ t("hiddenChats.unprotected") }}</p>
      <button
        v-if="isCryptoAvailable()"
        type="button"
        class="mt-2 min-h-tap rounded-xl border border-neutral-grad-1 bg-background-total-theme px-4 font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
        data-testid="hidden-chats-set-pin"
        @click="isSettingPin = true"
      >
        {{ t("pin.set") }}
      </button>
    </div>

    <ContactList filter="hidden" class="min-h-0 flex-1 overflow-y-auto" @select-room="emit('selectRoom')" />

    <HiddenChatsSettings v-if="isSettingsOpen" @close="isSettingsOpen = false" />
    <PinDialog v-if="isSettingPin" task="set" @close="isSettingPin = false" @done="onPinSet" />
  </section>
</template>
