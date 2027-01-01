import { computed } from "vue";
import { useCallStore } from "@/entities/call";
import { useI18n } from "@/shared/lib/i18n";
import { appLocked } from "@/shared/lib/app-lock";
import { hiddenFolderOpen } from "@/shared/lib/hidden-chats";
import { chatPrivacy } from "@/shared/lib/notifications/chat-privacy";

/** Who the call is with, as far as the screen may tell: a call can be answered
 *  while Forta is locked, by whoever holds the device, and in a hidden chat it
 *  may come at any moment. With the hidden chats open there is nothing to hide. */
export function useCallIdentity() {
  const callStore = useCallStore();
  const { t } = useI18n();
  const isAnonymous = computed(() => {
    const roomId = callStore.activeCall?.roomId;
    if (!roomId || (hiddenFolderOpen.value && !appLocked.value)) return false;
    return chatPrivacy(roomId) !== "full";
  });
  return {
    isAnonymous,
    name: computed(() => (isAnonymous.value ? t("titleBar.appName") : callStore.activeCall?.peerName ?? "")),
    address: computed(() => (isAnonymous.value ? "" : callStore.activeCall?.peerAddress ?? "")),
  };
}
