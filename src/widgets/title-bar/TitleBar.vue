<script setup lang="ts">
import { useAuthStore } from "@/entities/auth";
import { useTorStore } from "@/entities/tor";
import { getElectronAPI } from "@/shared/lib/platform";
import WindowControls from "./WindowControls.vue";

const authStore = useAuthStore();
const torStore = useTorStore();
const { t } = useI18n();
const router = useRouter();

const torStatusText = computed(() => {
  switch (torStore.status) {
    case "started": return t("tor.connected");
    case "running":
    case "install": return t("tor.connecting");
    case "failed": return t("tor.error");
    default: return t("tor.off");
  }
});

const isMac = getElectronAPI()?.platform === "darwin";

const torDotColor = computed(() => {
  switch (torStore.status) {
    case "started": return "#22c55e";
    case "running":
    case "install": return "#eab308";
    case "failed": return "#ef4444";
    default: return null;
  }
});
</script>

<template>
  <!-- Custom title bar — only rendered in Electron -->
  <div class="title-bar">
    <!-- macOS: empty space for traffic lights -->
    <div v-if="isMac" class="w-[76px] shrink-0" />

    <!-- App name + username -->
    <div class="flex min-w-0 flex-1 items-center gap-2 px-3">
      <span class="text-xs font-semibold text-text-color">{{ t("titleBar.appName") }}</span>
      <span
        v-if="authStore.userInfo?.name"
        class="truncate text-xs text-text-on-main-bg-color"
      >
        — {{ authStore.userInfo.name }}
      </span>
      <!-- Tor status badge -->
      <button
        v-if="torDotColor"
        class="tor-badge"
        :title="torStore.info || torStatusText"
        @click="router.push({ name: 'ChatPage', query: { tab: 'settings' } })"
      >
        <span
          class="tor-dot"
          :class="{ 'tor-dot--pulse': torStore.isConnecting }"
          :style="{ backgroundColor: torDotColor }"
        />
        <span class="tor-label" :style="{ color: torDotColor }">
          {{ torStore.isConnecting && torStore.info ? torStore.info.replace('Bootstrapped ', '') : torStatusText }}
        </span>
      </button>
    </div>

    <WindowControls />
  </div>
</template>

<style scoped>
.title-bar {
  display: flex;
  align-items: center;
  height: 32px;
  flex-shrink: 0;
  background: rgb(var(--background-total-theme));
  border-bottom: 1px solid rgb(var(--neutral-grad-0));
  -webkit-app-region: drag;
  user-select: none;
}

.tor-badge {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px 1px 4px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.06);
  -webkit-app-region: no-drag;
  cursor: pointer;
  position: relative;
}
.tor-badge::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: rgba(255, 255, 255, 0.06);
  opacity: 0;
  transition: opacity 0.15s;
  pointer-events: none;
}
.tor-badge:hover::before {
  opacity: 1;
}

.tor-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.tor-dot--pulse {
  animation: tor-pulse 1.5s ease-in-out infinite;
}

.tor-label {
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  line-height: 1;
}

@keyframes tor-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
</style>
