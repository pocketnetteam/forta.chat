<script setup lang="ts">
/** Minimize, maximize, close. Windows and Linux only: macOS has its own. */
import { getElectronAPI } from "@/shared/lib/platform";

const { t } = useI18n();
const isMac = getElectronAPI()?.platform === "darwin";
const isMaximized = ref(false);

onMounted(() => {
  const api = getElectronAPI();
  if (!api) return;
  api.onMaximized(() => { isMaximized.value = true; });
  api.onUnmaximized(() => { isMaximized.value = false; });
});

const minimize = () => getElectronAPI()?.minimize();
const maximize = () => getElectronAPI()?.maximize();
const close = () => getElectronAPI()?.close();
</script>

<template>
  <div v-if="!isMac" class="flex shrink-0">
    <button class="win-btn hover:bg-neutral-grad-0" @click="minimize" :title="t('titleBar.minimize')">
      <svg width="10" height="1" viewBox="0 0 10 1">
        <rect width="10" height="1" fill="currentColor" />
      </svg>
    </button>
    <button class="win-btn hover:bg-neutral-grad-0" @click="maximize" :title="t('titleBar.maximize')">
      <svg v-if="!isMaximized" width="10" height="10" viewBox="0 0 10 10">
        <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" fill="none" stroke-width="1" />
      </svg>
      <svg v-else width="10" height="10" viewBox="0 0 10 10">
        <rect x="2.5" y="0.5" width="7" height="7" stroke="currentColor" fill="none" stroke-width="1" />
        <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" fill="rgb(var(--background-total-theme))" stroke-width="1" />
      </svg>
    </button>
    <button class="win-btn hover:!bg-red-500 hover:!text-white" @click="close" :title="t('titleBar.close')">
      <svg width="10" height="10" viewBox="0 0 10 10">
        <line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" stroke-width="1.2" />
        <line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" stroke-width="1.2" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.win-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 32px;
  color: rgb(var(--text-on-main-bg-color));
  -webkit-app-region: no-drag;
  position: relative;
}
.win-btn::before {
  content: '';
  position: absolute;
  inset: 0;
  background: rgba(255, 255, 255, 0.1);
  opacity: 0;
  transition: opacity 0.1s;
  pointer-events: none;
}
.win-btn:hover::before {
  opacity: 1;
}
</style>
