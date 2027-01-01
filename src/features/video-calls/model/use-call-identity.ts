import { computed } from "vue";
import { useCallStore } from "@/entities/call";
import { useI18n } from "@/shared/lib/i18n";
import { chatPrivacy } from "@/shared/lib/notifications/chat-privacy";

/** Who the call is with, as far as the screen may tell: a call can be answered
 *  while Forta is locked, by whoever holds the device. */
export function useCallIdentity() {
  const callStore = useCallStore();
  const { t } = useI18n();
  const isAnonymous = computed(() => {
    const roomId = callStore.activeCall?.roomId;
    return !!roomId && chatPrivacy(roomId) !== "full";
  });
  return {
    isAnonymous,
    name: computed(() => (isAnonymous.value ? t("titleBar.appName") : callStore.activeCall?.peerName ?? "")),
    address: computed(() => (isAnonymous.value ? "" : callStore.activeCall?.peerAddress ?? "")),
  };
}
