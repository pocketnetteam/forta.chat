<script setup lang="ts">
/**
 * Settings → PIN lock. The way to the hidden chats for whoever cannot pull a
 * list down or has forgotten the secret code. It must not tell whether there
 * are any: with a PIN the button is always here, and without one the text is
 * the same with a code as with no hidden chats at all.
 */
import { useChatStore } from "@/entities/chat";
import { hiddenFolderSettings } from "@/shared/lib/hidden-chats";
import { isVaultOn, vaultRevision } from "@/shared/lib/vault";
import { SettingsSection } from "@/shared/ui/settings-section";
import { openHiddenFolder } from "../model/open-folder";

const { t } = useI18n();
const chatStore = useChatStore();

const hasPin = computed(() => {
  void vaultRevision.value;
  return isVaultOn();
});
const canOpen = computed(() =>
  hasPin.value || (chatStore.hiddenRooms.length > 0 && hiddenFolderSettings.value.code === null));
</script>

<template>
  <SettingsSection :title="t('hiddenChats.title')" :description="t('hiddenChats.about')" data-testid="hidden-chats-section">
    <button
      v-if="canOpen"
      type="button"
      class="min-h-tap w-full rounded-xl border border-neutral-grad-0 px-4 py-2.5 text-left text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
      data-testid="hidden-chats-open"
      @click="openHiddenFolder()"
    >
      {{ t("hiddenChats.open") }}
    </button>
    <p v-else class="text-xs text-text-on-main-bg-color">{{ t("hiddenChats.openNeedsPin") }}</p>
  </SettingsSection>
</template>
