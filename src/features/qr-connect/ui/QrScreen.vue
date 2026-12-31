<script setup lang="ts">
import { ref, useId } from "vue";
import { useDialogFocus } from "@/shared/lib/composables/use-dialog-focus";
import { useI18n } from "@/shared/lib/i18n";

/** A screen above everything else: the whole window of a phone, a card in the
 *  middle of a bigger one. Android Back is QrConnectHost's part. */
defineProps<{ title: string }>();
const emit = defineEmits<{ back: [] }>();

const { t } = useI18n();
const titleId = useId();
const root = ref<HTMLElement>();
const { keepInside } = useDialogFocus(root);

const handleKeydown = (event: KeyboardEvent) => {
  if (event.key === "Escape") {
    event.stopPropagation();
    emit("back");
  } else keepInside(event);
};
</script>

<template>
  <div
    ref="root"
    role="dialog"
    aria-modal="true"
    :aria-labelledby="titleId"
    tabindex="-1"
    class="safe-all fixed inset-0 z-[70] flex items-center justify-center bg-background-total-theme text-text-color outline-none sm:bg-background-overlay"
    @keydown="handleKeydown"
  >
    <div class="flex h-full w-full flex-col overflow-hidden bg-background-total-theme sm:h-auto sm:max-h-[calc(100%-2rem)] sm:max-w-[420px] sm:rounded-2xl sm:shadow-2xl">
      <header class="flex h-14 shrink-0 items-center gap-2 px-2">
        <button
          type="button"
          :aria-label="t('common.close')"
          class="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
          @click="emit('back')"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
        <h1 :id="titleId" class="min-w-0 flex-1 truncate text-lg font-semibold">{{ title }}</h1>
        <slot name="action" />
      </header>
      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        <div class="flex-1 px-6 pb-6">
          <slot />
        </div>
        <!-- In a low window it would cover what it is about: there it scrolls along.
             Text that goes on below the edge fades out, in both cases. -->
        <footer
          v-if="$slots.footer"
          class="sticky bottom-0 flex flex-col gap-2 bg-background-total-theme px-6 pb-6 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-gradient-to-t before:from-background-total-theme before:to-transparent [@media(max-height:600px)]:static [@media(max-height:600px)]:before:hidden"
        >
          <slot name="footer" />
        </footer>
        <div class="pointer-events-none sticky bottom-0 -mt-6 hidden h-6 shrink-0 bg-gradient-to-t from-background-total-theme to-transparent [@media(max-height:600px)]:block" />
      </div>
    </div>
  </div>
</template>
