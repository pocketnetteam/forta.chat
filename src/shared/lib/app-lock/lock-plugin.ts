import { registerPlugin } from "@capacitor/core";
import type { HiddenNotifications } from "@/shared/lib/hidden-chats";
import type { LockedNotifications } from "./lock-settings";

/** What native needs to know to keep quiet and to cover the screen. What is left
 *  out, because it cannot be read before the first unlock, stays as it was. */
export interface NativeLockState {
  /** A PIN is set. */
  pin: boolean;
  locked: boolean;
  autoLockMs?: number;
  notifications?: LockedNotifications;
  /** The accounts that exist under this PIN; null: all. */
  accounts?: string[] | null;
  /** Background of the page (#rrggbb), for the view that covers it. */
  color?: string;
}

/** The chats of one account. */
export interface NativeRooms {
  account: string;
  /** With a PIN, for the account on the screen. Left out, it stays as it was. */
  all?: string[];
  hidden: string[];
  /** Hidden under the main PIN: under the separate one they do not exist. */
  absent: string[];
  /** What notifications of hidden chats say. */
  hiddenNotifications: HiddenNotifications;
}

/** Android only: android/.../plugins/applock/AppLockPlugin.kt */
export interface AppLockPlugin {
  /** A new HMAC key in the Keystore, next to the ones that are there. */
  createKey(): Promise<{ id: string; rounds: number }>;
  /** Chained HMACs inside the Keystore. Rejects with code KEY_LOST when there is no such key. */
  derive(options: { id: string; data: string; rounds: number }): Promise<{ data: string }>;
  /** Delete the others, except those of the last day (empty: none is in use); null:
   *  every one, at once. */
  keepOnlyKey(options: { id: string | null }): Promise<void>;
  /** Everything but the plain keys has been written down: at the next start of the
   *  app replace the files of localStorage. Not accepted after several tries that
   *  came to nothing (StorageRenewal.kt). */
  renewStorage(): Promise<{ accepted: boolean }>;

  /** Milliseconds since the phone started, and how often it has started. */
  clock(): Promise<{ now: number; boot: number }>;
  readTries(): Promise<{ tries: string | null }>;
  writeTries(options: { tries: string | null }): Promise<void>;

  setState(state: NativeLockState): Promise<void>;
  setRooms(rooms: NativeRooms): Promise<void>;
  forgetAccount(options: { account: string }): Promise<void>;
  /** The longest absence since the last unlock, the present one included. The
   *  call screen, and a short trip to the camera or a file picker that the app
   *  itself has opened, are not absences. */
  away(): Promise<{ ms: number }>;
  /** The page shows what it should: take the native cover off. */
  uncover(): Promise<void>;
  /** A call was accepted on the ringer and waits for the app to start. */
  isCallWaiting(): Promise<{ waiting: boolean }>;

  /** Kept in memory for half a minute, given out once. */
  putTicket(options: { ticket: string }): Promise<void>;
  takeTicket(): Promise<{ ticket: string | null }>;

  /** Delete everything the app has stored; Android closes the app. */
  erase(): Promise<void>;
}

export const AppLock = registerPlugin<AppLockPlugin>("AppLock");
