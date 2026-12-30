<script setup lang="ts">
const props = withDefaults(defineProps<{
  firstLoad?: boolean;
  slow?: boolean;
  rows?: number;
  /** Step of the first sync, shown in place of the general hint. */
  progress?: { phase: "waiting" | "downloading" | "preparing"; bytes: number } | null;
}>(), {
  firstLoad: false,
  slow: false,
  rows: 6,
  progress: null,
});
const { t } = useI18n();

const progressText = computed(() => {
  if (!props.progress) return null;
  const mb = (props.progress.bytes / 1_000_000).toFixed(1);
  switch (props.progress.phase) {
    case "waiting": return t("contactList.firstSyncWaiting");
    case "downloading": return t("contactList.firstSyncDownloading", { mb });
    case "preparing": return t("contactList.firstSyncPreparing", { mb });
  }
});
</script>

<template>
  <div class="flex flex-col" :class="{ 'h-full': props.rows > 0 }">
    <!-- Full loading message — only on first login (no cache) -->
    <div v-if="props.firstLoad" class="flex flex-col items-center gap-2 px-4 pt-8 pb-4 text-center">
      <div class="contain-strict h-5 w-5 animate-spin rounded-full border-2 border-neutral-grad-2 border-t-primary" />
      <p class="text-sm font-medium text-neutral-content">{{ props.slow ? t('contactList.loadingChatsSlow') : t('contactList.loadingChats') }}</p>
      <p class="text-xs text-neutral-content/60">{{ progressText ?? (props.slow ? t('contactList.loadingChatsSlowHint') : t('contactList.loadingChatsHint')) }}</p>
    </div>

    <!-- Skeleton rows -->
    <div v-if="props.rows > 0" class="space-y-1">
      <div v-for="i in props.rows" :key="i" class="flex items-center gap-3 px-3 py-2.5">
        <div class="h-10 w-10 shrink-0 animate-pulse rounded-full bg-neutral-grad-2" />
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="h-3.5 w-24 animate-pulse rounded bg-neutral-grad-2" />
          <div
            class="h-3 animate-pulse rounded bg-neutral-grad-2"
            :style="{ width: `${100 + (i * 29) % 80}px` }"
          />
        </div>
        <div class="h-3 w-8 animate-pulse rounded bg-neutral-grad-2" />
      </div>
    </div>
  </div>
</template>
