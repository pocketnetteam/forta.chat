<script setup lang="ts">
import { useConnectivity } from "@/shared/lib/connectivity";

const props = withDefaults(defineProps<{
  firstLoad?: boolean;
  slow?: boolean;
  rows?: number;
  /** Step of the first sync, shown in place of the general hint. */
  progress?: { phase: "waiting" | "downloading" | "preparing" | "failed"; bytes: number; slow?: boolean } | null;
  /** The newest chats are below it, only the others are missing. */
  partial?: boolean;
}>(), {
  firstLoad: false,
  slow: false,
  rows: 6,
  progress: null,
  partial: false,
});
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18n();
const { isOnline } = useConnectivity();

/** The device did not get through the first sync: nothing runs until the user decides. */
const failed = computed(() => props.firstLoad && props.progress?.phase === "failed");

const title = computed(() => t(
  props.partial ? "contactList.loadingOtherChats"
  : props.slow ? "contactList.loadingChatsSlow"
  : "contactList.loadingChats",
));

const progressText = computed(() => {
  const mb = ((props.progress?.bytes ?? 0) / 1_000_000).toFixed(1);
  // The only step that needs no network.
  if (props.progress?.phase === "preparing") return t("contactList.firstSyncPreparing", { mb });
  if (!isOnline.value) return t("contactList.firstSyncOffline");
  switch (props.progress?.phase) {
    case "waiting": return t("contactList.firstSyncWaiting");
    case "downloading": return t(props.progress.slow ? "contactList.firstSyncSlow" : "contactList.firstSyncDownloading", { mb });
    default: return null;
  }
});
</script>

<template>
  <div class="flex flex-col" :class="{ 'h-full': props.rows > 0 }">
    <!-- Full loading message — only on first login (no cache) -->
    <div v-if="failed" role="alert" class="flex flex-col items-center gap-2 px-4 pt-8 pb-4 text-center">
      <p class="text-sm font-medium text-neutral-content">{{ t('contactList.firstSyncFailed') }}</p>
      <p class="text-xs text-neutral-content/60">{{ t('contactList.firstSyncFailedHint') }}</p>
      <button
        type="button"
        class="mt-1 rounded-lg bg-color-bg-ac px-4 py-2 text-sm font-medium text-text-on-bg-ac-color transition-colors hover:bg-color-bg-ac/90"
        @click="emit('retry')"
      >
        {{ t('contactList.firstSyncRetry') }}
      </button>
    </div>
    <div v-else-if="props.firstLoad" class="flex flex-col items-center gap-2 px-4 pt-8 pb-4 text-center">
      <div class="contain-strict h-5 w-5 animate-spin rounded-full border-2 border-neutral-grad-2 border-t-primary" />
      <p class="text-sm font-medium text-neutral-content">{{ title }}</p>
      <p class="text-xs text-neutral-content/60">{{ progressText ?? (props.slow ? t('contactList.loadingChatsSlowHint') : t('contactList.loadingChatsHint')) }}</p>
    </div>

    <!-- Skeleton rows -->
    <div v-if="props.rows > 0 && !failed" class="space-y-1">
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
