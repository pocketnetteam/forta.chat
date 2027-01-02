<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useAuthStore } from "@/entities/auth";
import { useCallStore } from "@/entities/call";
import { useChatStore } from "@/entities/chat";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import { useQrConnectStore } from "../model/qr-connect-store";
import { loadScreen } from "./load-screen";
import NoteScreen from "./NoteScreen.vue";
import PairingScreen from "./PairingScreen.vue";
import PersonScreen from "./PersonScreen.vue";

const auth = useAuthStore();
const qr = useQrConnectStore();
const chatStore = useChatStore();
const callStore = useCallStore();
const router = useRouter();

// With the QR libraries, which nobody needs who came by a link.
const MyCodeScreen = loadScreen(() => import("./MyCodeScreen.vue"));
const ScannerScreen = loadScreen(() => import("./ScannerScreen.vue"));

/** A call in full view goes first, and has the camera. */
const view = computed(() => (qr.isReady && !(callStore.isInCall && !callStore.minimized) ? qr.view : null));

useAndroidBackHandler("qr-connect", 100, () => {
  if (!view.value) return false;
  qr.back();
  return true;
});

const openMyCode = () => qr.show({ name: "myCode" });
const openScanner = () => qr.show({ name: "scanner" });
const openChat = (roomId: string) => {
  qr.close();
  chatStore.setActiveRoom(roomId);
  void router.push({ name: "ChatPage" });
};
</script>

<template>
  <Teleport to="body">
    <MyCodeScreen v-if="view?.name === 'myCode' && auth.address" :address="auth.address" @back="qr.back" @scan="openScanner" />
    <ScannerScreen v-else-if="view?.name === 'scanner'" @back="qr.back" @my-code="openMyCode" @look="qr.look" @picture="qr.openText" />
    <PersonScreen v-else-if="view?.name === 'person'" :key="view.address" :address="view.address" @back="qr.back" @open-chat="openChat" />
    <NoteScreen v-else-if="view?.name === 'note'" :note="view.note" @back="qr.back" @scan="openScanner" @my-code="openMyCode" />
    <PairingScreen
      v-else-if="view?.name === 'pairing' && qr.session"
      :key="qr.session.view.computer"
      :session="qr.session"
      @back="qr.back"
      @scan="openScanner"
      @open-chat="openChat"
    />
  </Teleport>
</template>
