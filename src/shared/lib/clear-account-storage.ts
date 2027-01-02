import { PAIRING_ROOMS_KEY } from "./bastywin-pair/asked-rooms";
import { REFERRAL_KEY } from "./open-link-request";

/**
 * Remove all account-specific localStorage keys.
 * Preserves device settings: theme, locale, call device preferences.
 * When address is provided, also removes per-account pinned/muted keys.
 */
export function clearAccountLocalStorage(address?: string): void {
  // Remove prefixed per-room keys
  const toRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    if (key.startsWith("bastyon-cache-ts:")) toRemove.push(key);
  }
  for (const key of toRemove) localStorage.removeItem(key);

  // Remove known account-specific keys
  localStorage.removeItem("bastyon-chat-join-room");
  localStorage.removeItem(REFERRAL_KEY);
  localStorage.removeItem("bastyon-chat-deleted-rooms");
  localStorage.removeItem(PAIRING_ROOMS_KEY);

  if (address) {
    localStorage.removeItem(`chat_pinned_rooms:${address}`);
    localStorage.removeItem(`chat_muted_rooms:${address}`);
    localStorage.removeItem(`dsname_${address}`);
    localStorage.removeItem(`forta-chat:hidden-chats:${address}`);
  }
}
