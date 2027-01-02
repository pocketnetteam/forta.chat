<script setup lang="ts">
import { ref } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import { useI18n } from "@/shared/lib/i18n";
import { useOutboxHealth } from "../model/use-outbox-health";

const { t } = useI18n();
const authStore = useAuthStore();
const chatStore = useChatStore();
const { stuckCount, roomWait, check } = useOutboxHealth(
  () => getMatrixClientService().isReady(),
  () => chatStore.activeRoomId,
);
const reconnecting = ref(false);
const WAIT_TEXT = {
  keys: "outbox.waitingKeys",
  upload: "outbox.waitingUpload",
  server: "outbox.waitingServer",
} as const;

const handleReconnect = async () => {
  if (reconnecting.value) return;
  reconnecting.value = true;
  try {
    await authStore.initMatrix();
    await check();
  } finally {
    reconnecting.value = false;
  }
};
</script>

<template>
  <div
    v-if="stuckCount > 0"
    class="mx-2 mb-2 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-text-color"
    role="status"
  >
    <span class="flex-1 leading-snug">{{ t("outbox.waiting", { count: stuckCount }) }}</span>
    <button
      type="button"
      class="rounded-md px-2 py-1 text-xs font-medium underline-offset-2 hover:underline disabled:opacity-60"
      :disabled="reconnecting"
      @click="handleReconnect"
    >
      {{ reconnecting ? t("outbox.reconnecting") : t("outbox.reconnect") }}
    </button>
  </div>
  <div
    v-else-if="roomWait"
    class="mx-2 mb-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm leading-snug text-text-color"
    role="status"
  >
    {{ t(WAIT_TEXT[roomWait.reason], {
      count: roomWait.count, seconds: Math.round(roomWait.ageMs / 1000),
    }) }}
  </div>
</template>
