/**
 * What the user chose about the lock. Kept in the vault, apart for each PIN;
 * readable while the lock is over a running app.
 */
import { currentVault } from "@/shared/lib/vault";

/** Minutes after leaving the app; 0: at once. */
export const AUTO_LOCK_MINUTES = [0, 1, 5, 60] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];

/** What a notification says while the app is locked: that there is a message,
 *  nothing at all, or as much as without a PIN. */
export const LOCKED_NOTIFICATIONS = ["hidden", "none", "full"] as const;
export type LockedNotifications = (typeof LOCKED_NOTIFICATIONS)[number];

export interface LockSettings {
  autoLockMinutes: AutoLockMinutes;
  lockedNotifications: LockedNotifications;
}

export const DEFAULT_LOCK_SETTINGS: LockSettings = { autoLockMinutes: 1, lockedNotifications: "hidden" };

const SETTINGS_ENTRY = "lock-settings";

const isOneOf = <T>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value);

export function readLockSettings(): LockSettings {
  let stored: Partial<LockSettings> = {};
  try {
    stored = JSON.parse(currentVault()?.get(null, SETTINGS_ENTRY) ?? "null") ?? {};
  } catch { /* unreadable: the defaults */ }
  return {
    autoLockMinutes: isOneOf(AUTO_LOCK_MINUTES, stored.autoLockMinutes)
      ? stored.autoLockMinutes
      : DEFAULT_LOCK_SETTINGS.autoLockMinutes,
    lockedNotifications: isOneOf(LOCKED_NOTIFICATIONS, stored.lockedNotifications)
      ? stored.lockedNotifications
      : DEFAULT_LOCK_SETTINGS.lockedNotifications,
  };
}

export function writeLockSettings(change: Partial<LockSettings>): LockSettings {
  const settings = { ...readLockSettings(), ...change };
  currentVault()?.set(null, SETTINGS_ENTRY, JSON.stringify(settings));
  return settings;
}
