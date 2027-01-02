<script setup lang="ts">
import type { SelectionAction } from "../model/selection-action";

interface Props {
  count: number;
  /** The selected chats are hidden ones. */
  hiddenChats?: boolean;
}

defineProps<Props>();
const emit = defineEmits<{
  cancel: [];
  action: [type: SelectionAction];
}>();

const { t } = useI18n();
</script>

<template>
  <!-- In a narrow sidebar the buttons give way, not the text. -->
  <div class="flex h-14 items-center gap-1 border-b border-neutral-grad-0 px-2">
    <!-- Cancel + counter -->
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full transition-colors hover:bg-neutral-grad-0"
      :aria-label="t('common.cancel')"
      @click="emit('cancel')"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
      </svg>
    </button>
    <span class="mx-1 shrink-0 text-sm font-semibold text-text-color">
      {{ t("selection.selected", { count }) }}
    </span>

    <div class="flex-1" />

    <!-- Bulk actions -->
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
      :title="t('contactList.markAsRead')"
      @click="emit('action', 'read')"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12" />
      </svg>
    </button>
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
      :title="t('contactList.pin')"
      @click="emit('action', 'pin')"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <line x1="12" y1="17" x2="12" y2="22" /><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
      </svg>
    </button>
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
      :title="t('contactList.mute')"
      @click="emit('action', 'mute')"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><line x1="23" y1="9" x2="17" y2="15" /><line x1="17" y1="9" x2="23" y2="15" />
      </svg>
    </button>
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
      :title="t(hiddenChats ? 'hiddenChats.unhide' : 'hiddenChats.hide')"
      :aria-label="t(hiddenChats ? 'hiddenChats.unhide' : 'hiddenChats.hide')"
      data-testid="selection-hide"
      @click="emit('action', hiddenChats ? 'unhide' : 'hide')"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <template v-if="hiddenChats">
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" />
        </template>
        <path v-else d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24M1 1l22 22" />
      </svg>
    </button>
    <button
      class="btn-press flex h-9 w-9 items-center justify-center rounded-full text-color-bad transition-colors hover:bg-color-bad/10"
      :title="t('contactList.delete')"
      @click="emit('action', 'delete')"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      </svg>
    </button>
  </div>
</template>
