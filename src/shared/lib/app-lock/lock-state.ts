/**
 * Whether the lock screen is up. Whatever has to behave differently while it is
 * (notifications, calls, links, sharing) asks here. Only features/app-lock
 * changes it; without a PIN it is always false.
 */
import { readonly, ref } from "vue";

const locked = ref(false);

export const appLocked = readonly(locked);
export const isAppLocked = (): boolean => locked.value;

export function setAppLocked(value: boolean): void {
  locked.value = value;
}
