/**
 * How much may be said about a chat where others can read it: in a notification
 * and on the screen of a call. `full` is the case without a PIN lock, for a chat
 * that is not hidden.
 */
import { isAppLocked } from "@/shared/lib/app-lock";
import { readLockSettings } from "@/shared/lib/app-lock/lock-settings";
import { hiddenFolderSettings, isAbsentChat, isHiddenChat } from "@/shared/lib/hidden-chats";
import { tRaw } from "@/shared/lib/i18n";

/** `hidden`: that something has come, not from whom and what. `none`: nothing. */
export type ChatPrivacy = "full" | "hidden" | "none";

/** Whether or not the folder of hidden chats is open: a notification stays when it is closed. */
export function chatPrivacy(roomId: string): ChatPrivacy {
  if (isAbsentChat(roomId)) return "none";
  const whileLocked = isAppLocked() ? readLockSettings().lockedNotifications : "full";
  if (!isHiddenChat(roomId) || whileLocked === "none") return whileLocked;
  return hiddenFolderSettings.value.notifications;
}

/** The name for the screens and notifications of a call, which others can see. */
export const nameToShow = (roomId: string | undefined, name: string): string =>
  !roomId || chatPrivacy(roomId) === "full" ? name : tRaw("titleBar.appName");
