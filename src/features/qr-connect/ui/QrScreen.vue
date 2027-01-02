<script setup lang="ts">
import { ref, useId } from "vue";
import { useDialogFocus } from "@/shared/lib/composables/use-dialog-focus";
import { useI18n } from "@/shared/lib/i18n";

/** A screen above everything else: the whole window of a phone, a card in the
 *  middle of a bigger one. On a phone held sideways the buttons are beside the
 *  content. Android Back is QrConnectHost's part. With `isCamera` it is black in
 *  both themes, and `backdrop` fills it. */
defineProps<{ title: string; isCamera?: boolean }>();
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
    class="safe-all fixed inset-0 z-[70] flex items-center justify-center outline-none roomy:bg-background-overlay"
    :class="isCamera ? 'bg-black text-white' : 'bg-background-total-theme text-text-color'"
    @keydown="handleKeydown"
  >
    <div
      class="relative flex h-full w-full flex-col overflow-hidden roomy:max-h-[calc(100%-2rem)] roomy:max-w-[420px] roomy:rounded-2xl roomy:shadow-2xl"
      :class="isCamera ? 'bg-black roomy:h-[720px]' : 'bg-background-total-theme roomy:h-auto'"
    >
      <slot name="backdrop" />
      <header class="relative flex h-14 shrink-0 items-center gap-2 px-2" :class="{ 'bg-black/50': isCamera }">
        <button
          type="button"
          :aria-label="t('common.close')"
          class="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors"
          :class="isCamera ? 'hover:bg-white/20' : 'text-text-on-main-bg-color hover:bg-neutral-grad-0'"
          @click="emit('back')"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
        <h1 :id="titleId" class="min-w-0 flex-1 truncate text-lg font-semibold">{{ title }}</h1>
      </header>
      <div v-if="isCamera" class="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        <slot />
      </div>
      <div v-else class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain low-wide:flex-row low-wide:overflow-hidden">
        <div class="flex-1 px-6 pb-6 low-wide:overflow-y-auto low-wide:overscroll-contain">
          <slot />
          <div class="pointer-events-none sticky -bottom-6 -mb-6 hidden h-6 bg-gradient-to-t from-background-total-theme to-transparent low-wide:block" />
        </div>
        <!-- In a short window it would cover what it is about: there it scrolls along, or
             is beside it. Text that goes on below the edge fades out in all of them.
             The buttons grow with a big system font. -->
        <footer
          v-if="$slots.footer"
          class="sticky bottom-0 flex flex-col gap-2 bg-background-total-theme px-6 pb-6 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-gradient-to-t before:from-background-total-theme before:to-transparent short:static short:before:hidden low-wide:w-2/5 low-wide:overflow-y-auto low-wide:[&>:first-child]:mt-auto low-wide:[&>:last-child]:mb-auto [&_button]:h-auto [&_button]:min-h-12 [&_button]:px-2 [&_button]:py-1 [&_button]:leading-tight"
        >
          <slot name="footer" />
        </footer>
        <div class="pointer-events-none sticky bottom-0 -mt-6 hidden h-6 shrink-0 bg-gradient-to-t from-background-total-theme to-transparent short:block low-wide:hidden" />
      </div>
    </div>
  </div>
</template>
