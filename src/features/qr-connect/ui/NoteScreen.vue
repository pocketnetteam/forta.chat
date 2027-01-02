<script setup lang="ts">
import { computed } from "vue";
import { useI18n, type TranslationKey } from "@/shared/lib/i18n";
import { openExternalUrl } from "@/shared/lib/open-external-url";
import Button from "@/shared/ui/button/Button.vue";
import type { Note } from "../model/qr-connect-store";
import CopyButton from "./CopyButton.vue";
import QrScreen from "./QrScreen.vue";

/** A code there is nothing to open for: says what it is, and does nothing by itself. */
const props = defineProps<{ note: Note }>();
const emit = defineEmits<{ back: []; scan: []; myCode: [] }>();

const { t } = useI18n();

const TITLES: Record<Note["kind"], TranslationKey> = {
  self: "qrNote.self",
  secret: "qrNote.secret",
  damaged: "qrNote.damaged",
  link: "qrNote.link",
  text: "qrNote.text",
};
const HINTS: Record<Note["kind"], TranslationKey> = {
  self: "qrNote.selfHint",
  secret: "qrNote.secretHint",
  damaged: "qrNote.damagedHint",
  link: "qrNote.linkHint",
  text: "qrNote.textHint",
};

const link = computed(() => (props.note.kind === "link" ? props.note : null));
/** What can be copied: the text somebody else put into the code. */
const content = computed(() => (props.note.kind === "text" ? props.note.text : link.value?.url ?? null));
</script>

<template>
  <QrScreen :title="t('qrConnect.title')" @back="emit('back')">
    <div class="flex flex-col items-center gap-3 pb-4 pt-1 text-center">
      <div
        class="flex h-16 w-16 items-center justify-center rounded-full text-white low:hidden"
        :class="note.kind === 'secret' ? 'bg-color-bad' : 'bg-color-bg-ac'"
      >
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path v-if="note.kind === 'secret'" d="M6 11V8a6 6 0 0 1 12 0v3M5 11h14v10H5zM12 15v2" />
          <path v-else-if="note.kind === 'self'" d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z" />
          <path v-else-if="note.kind === 'damaged'" d="M12 7v6m0 4h.01" />
          <path v-else-if="note.kind === 'link'" d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
          <path v-else d="M5 6h14M5 12h14M5 18h8" />
        </svg>
      </div>
      <h2 class="text-xl font-semibold text-text-color">{{ t(TITLES[note.kind]) }}</h2>
    </div>

    <template v-if="content !== null">
      <p v-if="link" dir="ltr" class="break-all pb-2 text-center text-base font-medium text-text-color">{{ link.host }}</p>
      <p dir="auto" class="max-h-48 select-text overflow-y-auto whitespace-pre-wrap break-all rounded-xl bg-neutral-grad-0 px-4 py-3 text-sm leading-relaxed text-text-color">{{ content }}</p>
    </template>
    <p class="pt-3 text-center text-sm leading-relaxed text-text-color">{{ t(HINTS[note.kind]) }}</p>

    <template #footer>
      <Button v-if="note.kind === 'self'" size="lg" variant="secondary" @click="emit('myCode')">{{ t("qrConnect.myCode") }}</Button>
      <Button v-if="link" size="lg" variant="secondary" @click="openExternalUrl(link.url)">{{ t("qrNote.openInBrowser") }}</Button>
      <CopyButton v-if="content !== null" :text="content" :label="t('qrNote.copy')" />
      <Button size="lg" @click="emit('scan')">{{ t("qrNote.scanAgain") }}</Button>
    </template>
  </QrScreen>
</template>
