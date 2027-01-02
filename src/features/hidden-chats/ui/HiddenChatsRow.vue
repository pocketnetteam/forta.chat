<script setup lang="ts">
/** The way to the hidden chats: appears above the list of chats when it is pulled down. */
import { useChatStore } from "@/entities/chat";
import { hiddenFolderOpen, hiddenFolderSettings } from "@/shared/lib/hidden-chats";
import { openHiddenFolder } from "../model/open-folder";
import { useRowReveal } from "../model/use-row-reveal";

/** `area`: where the list is pulled. */
const props = defineProps<{ area?: HTMLElement }>();

const { t } = useI18n();
const chatStore = useChatStore();
/** With a secret code there is nothing to see here, not even when somebody looks for it. */
const hasRow = computed(() => chatStore.hiddenRooms.length > 0 && hiddenFolderSettings.value.code === null);
const { isRevealed } = useRowReveal(() => props.area, () => hasRow.value);
watch(hiddenFolderOpen, () => { isRevealed.value = false; });
/** Chats, as next to the tabs above. */
const unread = computed(() =>
  chatStore.hiddenRooms.filter((room) => room.unreadCount > 0 && !chatStore.mutedRoomIds.has(room.id)).length);
</script>

<template>
  <transition name="hidden-row">
    <div v-if="hasRow && isRevealed" class="hidden-row shrink-0 overflow-hidden">
      <button
        type="button"
        class="flex min-h-[3.5rem] w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-neutral-grad-0"
        :aria-label="unread ? t('hiddenChats.unread', { n: unread }) : undefined"
        data-testid="hidden-chats-row"
        @click="openHiddenFolder()"
      >
        <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-neutral-grad-0 text-text-on-main-bg-color">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="11" width="18" height="11" rx="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </span>
        <span class="min-w-0 flex-1 truncate text-[15px] font-medium text-text-color">{{ t("hiddenChats.title") }}</span>
        <span
          v-if="unread"
          class="flex h-[20px] min-w-[20px] shrink-0 items-center justify-center rounded-full bg-neutral-grad-2 px-1.5 text-[11px] font-medium text-white"
        >
          {{ unread > 99 ? "99+" : unread }}
        </span>
      </button>
    </div>
  </transition>
</template>

<style scoped>
.hidden-row {
  max-height: 8rem;
}
.hidden-row-enter-active,
.hidden-row-leave-active {
  transition: max-height 0.2s ease, opacity 0.2s ease;
}
.hidden-row-enter-from,
.hidden-row-leave-to {
  max-height: 0;
  opacity: 0;
}
@media (prefers-reduced-motion: reduce) {
  .hidden-row-enter-active,
  .hidden-row-leave-active {
    transition: none;
  }
}
</style>
