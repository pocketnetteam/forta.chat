/** "Hide chat" and "Unhide", wherever they are chosen. */
import { shallowRef } from "vue";
import { useChatStore } from "@/entities/chat";
import { hiddenFolderSettings, hideChats, unhideChats } from "@/shared/lib/hidden-chats";
import { tRaw } from "@/shared/lib/i18n";
import { closeNotifications } from "@/shared/lib/notifications/web-notifier";
import { isAndroid, isNative } from "@/shared/lib/platform";
import { useToast } from "@/shared/lib/use-toast";
import { isVaultOn } from "@/shared/lib/vault";

/** Long enough to read where the chats have gone. */
const TOAST_MS = 6_000;

/** Wait for an answer: with a PIN, or without protection? */
export const chatsToHide = shallowRef<string[] | null>(null);

/** Asks once: whoever already has hidden chats without a PIN has decided. */
export function requestHide(roomIds: string[]): void {
  if (isVaultOn() || useChatStore().hiddenRooms.length > 0) hideNow(roomIds);
  else chatsToHide.value = roomIds;
}

/** What is on the screen of the device already has names and text in it. */
function removeNotifications(roomIds: string[]): void {
  closeNotifications(roomIds);
  if (!isAndroid) return;
  void import("@/shared/lib/push/push-data-plugin")
    .then(({ PushData }) => Promise.all(roomIds.map((roomId) => PushData.cancelNotification({ roomId }))))
    .catch(() => console.warn("[hidden-chats] notifications could not be removed"));
}

function wayBack(): string {
  if (hiddenFolderSettings.value.code) return tRaw("hiddenChats.doneCode");
  const isTouch = isNative || window.matchMedia("(pointer: coarse)").matches;
  return tRaw(isTouch ? "hiddenChats.donePull" : "hiddenChats.doneScroll");
}

export function hideNow(roomIds: string[]): void {
  chatsToHide.value = null;
  hideChats(roomIds);
  removeNotifications(roomIds);
  useToast().toast(wayBack(), "success", TOAST_MS);
}

export function showAgain(roomIds: string[]): void {
  unhideChats(roomIds);
  useToast().toast(tRaw("hiddenChats.shownAgain"), "success");
}
