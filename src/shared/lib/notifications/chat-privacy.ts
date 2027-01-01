/**
 * How much may be said about a chat where others can read it: in a notification
 * and on the screen of a call. `full` is the case without a PIN lock.
 */
import { isAppLocked } from "@/shared/lib/app-lock";
import { readLockSettings } from "@/shared/lib/app-lock/lock-settings";
import { tRaw } from "@/shared/lib/i18n";

/** `hidden`: that something has come, not from whom and what. `none`: nothing. */
export type ChatPrivacy = "full" | "hidden" | "none";

export function chatPrivacy(_roomId: string): ChatPrivacy {
  return isAppLocked() ? readLockSettings().lockedNotifications : "full";
}

/** The name for the screens and notifications of a call, which others can see. */
export const nameToShow = (roomId: string | undefined, name: string): string =>
  !roomId || chatPrivacy(roomId) === "full" ? name : tRaw("titleBar.appName");
