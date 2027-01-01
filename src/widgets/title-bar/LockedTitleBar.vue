<script setup lang="ts">
/** The title bar over the lock screen: the window can be moved and closed, but
 *  it names no account. */
import { getElectronAPI } from "@/shared/lib/platform";
import WindowControls from "./WindowControls.vue";

const { t } = useI18n();
const isMac = getElectronAPI()?.platform === "darwin";
</script>

<template>
  <div class="locked-title-bar">
    <div v-if="isMac" class="w-[76px] shrink-0" />
    <span class="min-w-0 flex-1 px-3 text-xs font-semibold text-text-color">{{ t("titleBar.appName") }}</span>
    <WindowControls />
  </div>
</template>

<style scoped>
.locked-title-bar {
  display: flex;
  align-items: center;
  height: 32px;
  flex-shrink: 0;
  -webkit-app-region: drag;
  user-select: none;
}
</style>
