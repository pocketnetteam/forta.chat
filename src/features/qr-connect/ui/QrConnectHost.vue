<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useCallStore } from "@/entities/call";
import { useChatStore } from "@/entities/chat";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import { useQrConnectStore } from "../model/qr-connect-store";
import PairingScreen from "./PairingScreen.vue";

const qr = useQrConnectStore();
const chatStore = useChatStore();
const callStore = useCallStore();
const router = useRouter();

/** A call in full view goes first, and has the camera. */
const isShown = computed(() => qr.isReady && !(callStore.isInCall && !callStore.minimized));

useAndroidBackHandler("qr-connect", 100, () => {
  if (!isShown.value || !qr.isPairingOpen) return false;
  qr.closePairing();
  return true;
});

const openChat = (roomId: string) => {
  qr.closePairing();
  chatStore.setActiveRoom(roomId);
  void router.push({ name: "ChatPage" });
};
</script>

<template>
  <Teleport to="body">
    <PairingScreen
      v-if="isShown && qr.isPairingOpen && qr.session"
      :key="qr.session.view.computer"
      :session="qr.session"
      @back="qr.closePairing"
      @open-chat="openChat"
    />
  </Teleport>
</template>
