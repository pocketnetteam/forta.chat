<script setup lang="ts">
import { useI18n } from "@/shared/lib/i18n";
import { useWebAppUpdate } from "@/shared/lib/web-app-update";

const { t } = useI18n();
const { shouldShow, reload } = useWebAppUpdate();
</script>

<template>
  <transition name="web-update-banner">
    <div
      v-if="shouldShow"
      data-testid="web-update-banner"
      class="flex items-center gap-3 bg-amber-600 px-3 py-2 text-white shadow-md"
      role="status"
    >
      <div class="min-w-0 flex-1">
        <div class="text-sm font-semibold leading-tight">{{ t("webUpdate.title") }}</div>
        <div class="text-xs leading-tight opacity-90">{{ t("webUpdate.hint") }}</div>
      </div>

      <button
        type="button"
        data-testid="web-update-reload"
        class="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-semibold text-amber-700 active:bg-amber-50"
        @click="reload"
      >
        {{ t("webUpdate.reload") }}
      </button>
    </div>
  </transition>
</template>

<style scoped>
.web-update-banner-enter-active,
.web-update-banner-leave-active {
  transition: max-height 250ms ease, opacity 250ms ease;
  overflow: hidden;
}
.web-update-banner-leave-active {
  pointer-events: none;
}
.web-update-banner-enter-from,
.web-update-banner-leave-to {
  max-height: 0;
  opacity: 0;
}
.web-update-banner-enter-to,
.web-update-banner-leave-from {
  max-height: 64px;
  opacity: 1;
}
</style>
