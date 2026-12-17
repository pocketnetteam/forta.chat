<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { BASTYON_ADDRESS_RE } from "@/shared/lib/parse-invite-url";
import { useI18n } from "@/shared/lib/i18n";

const ProfileQrModal = defineAsyncComponent(() => import("./ProfileQrModal.vue"));
const authStore = useAuthStore();
const { t } = useI18n();
const isOpen = ref(false);
const hasAddress = () => !!authStore.address && BASTYON_ADDRESS_RE.test(authStore.address);

watch(() => authStore.address, () => { isOpen.value = false; }, { flush: "sync" });
</script>

<template>
  <div v-if="hasAddress()" class="mb-3 flex justify-start">
    <button
      type="button"
      class="inline-flex items-center gap-2 rounded-lg px-2 py-2 text-sm font-medium text-color-txt-ac hover:bg-neutral-grad-0"
      @click="isOpen = true"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <path d="M14 14h3v3h4v4h-7v-4m7-3v2" />
      </svg>
      {{ t("profile.shareQr") }}
    </button>
    <ProfileQrModal v-if="isOpen" :address="authStore.address!" @close="isOpen = false" />
  </div>
</template>
