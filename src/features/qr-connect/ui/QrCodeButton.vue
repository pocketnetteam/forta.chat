<script setup lang="ts">
import { useAuthStore } from "@/entities/auth";
import { useI18n } from "@/shared/lib/i18n";
import { useQrConnectStore } from "../model/qr-connect-store";

/** One tap to "My QR code", and from there to the scanner. For the page headers. */
const auth = useAuthStore();
const qr = useQrConnectStore();
const { t } = useI18n();
</script>

<template>
  <button
    v-if="auth.address"
    type="button"
    class="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
    :title="t('qrConnect.title')"
    :aria-label="t('qrConnect.button')"
    @click="qr.show({ name: 'myCode' })"
  >
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4v4h-7v-4M21 14v.01" />
    </svg>
  </button>
</template>
