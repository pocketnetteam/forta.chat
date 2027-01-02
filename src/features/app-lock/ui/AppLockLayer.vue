<script setup lang="ts">
/**
 * The lock over a running app. Mounted as long as a PIN is set. What is behind
 * it is hidden by the class on <html> (main.css), not by this element: also a
 * dialog that opens later stays out of sight.
 */
import { useCallStore } from "@/entities/call";
import { useAuthStore } from "@/entities/auth";
import { appLocked } from "@/shared/lib/app-lock";
import { pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import { useToast } from "@/shared/lib/use-toast";
import { currentVault } from "@/shared/lib/vault";
import { startLockWatch } from "../model/lock-watch";
import LockScreen from "./LockScreen.vue";
import PinConfirm from "./PinConfirm.vue";

const { t } = useI18n();
const callStore = useCallStore();
const authStore = useAuthStore();
const { toast } = useToast();

let stopWatch: (() => void) | undefined;
onMounted(() => { stopWatch = startLockWatch(); });
/** The lock screen has a number pad of its own, and whoever unlocks starts afresh. */
const cancelPrompt = (): void => pinPrompt.value?.answer(false);
watch(appLocked, (locked) => { if (locked) cancelPrompt(); }, { flush: "sync" });
onBeforeUnmount(() => {
  stopWatch?.();
  cancelPrompt();
});

const vault = currentVault();
if (vault) vault.onSaveFailed = () => toast(t("pin.saveFailed"), "error", 6000);

// Back never reaches what is behind the lock, it leaves the app. A call in front
// of the lock takes it for itself.
useAndroidBackHandler("app-lock", 110, () => {
  if (!appLocked.value || (callStore.isInCall && !callStore.minimized)) return false;
  void import("@capacitor/app").then(({ App }) => App.minimizeApp());
  return true;
});

const canReturnToCall = computed(() => callStore.isInCall && callStore.minimized);
// At once as well: the app may have been killed right after the last account had signed out.
watch(() => authStore.sessions.length, async (count) => {
  if (count > 0 || appLocked.value) return;
  const { dropPinWithoutAccounts } = await import("../model/pin-manager");
  await dropPinWithoutAccounts().catch(() => undefined);
}, { immediate: true });
</script>

<template>
  <PinConfirm v-if="pinPrompt" :prompt="pinPrompt" />
  <Teleport to="body">
    <div v-if="appLocked" data-lock-layer class="fixed inset-0 z-[45] flex flex-col">
      <LockScreen class="min-h-0 flex-1">
        <template #top>
          <slot name="top" />
          <button
            v-if="canReturnToCall"
            type="button"
            class="min-h-tap w-full bg-color-good px-4 py-2 text-sm font-medium text-white"
            @click="callStore.minimized = false"
          >
            {{ t("call.returnToCall") }}
          </button>
        </template>
      </LockScreen>
    </div>
  </Teleport>
</template>
