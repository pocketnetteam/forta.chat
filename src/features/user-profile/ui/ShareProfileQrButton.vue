<script setup lang="ts">
import { computed } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useQrConnectStore } from "@/features/qr-connect";
import { BASTYON_ADDRESS_RE } from "@/shared/lib/parse-invite-url";
import { useI18n } from "@/shared/lib/i18n";

const authStore = useAuthStore();
const qrConnect = useQrConnectStore();
const { t } = useI18n();
const hasAddress = computed(() => !!authStore.address && BASTYON_ADDRESS_RE.test(authStore.address));
</script>

<template>
  <div v-if="hasAddress" class="mb-3 flex justify-start">
    <button
      type="button"
      class="inline-flex items-center gap-2 rounded-lg px-2 py-2 text-sm font-medium text-color-txt-ac hover:bg-neutral-grad-0"
      @click="qrConnect.show({ name: 'myCode' })"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <path d="M14 14h3v3h4v4h-7v-4m7-3v2" />
      </svg>
      {{ t("qrConnect.myCode") }}
    </button>
  </div>
</template>
