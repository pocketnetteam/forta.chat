/**
 * Whether the hidden chats are open. Everything that opens a chat goes through
 * `setActiveRoom` of the chat store, and that asks here, so there is no way to a
 * hidden chat around the PIN: not a notification, a link, a call or a contact.
 */
import { readonly, ref } from "vue";
import { isAbsentChat, isHiddenChat } from "./hidden-chats";

const isOpen = ref(false);
export const hiddenFolderOpen = readonly(isOpen);
export const setHiddenFolderOpen = (open: boolean): void => { isOpen.value = open; };

/** Somebody else may hold the device by then. */
const CLOSES_AFTER_MS = 60_000;
export function closeHiddenFolderAfter(absenceMs: number): void {
  if (absenceMs >= CLOSES_AFTER_MS) setHiddenFolderOpen(false);
}

type Opener = (then: () => void) => void;
let opener: Opener | null = null;
/** What asks for the PIN: features/hidden-chats. */
export const setHiddenFolderOpener = (open: Opener | null): void => { opener = open; };

/** False: not now. A hidden chat is opened with `retry` once the PIN was entered,
 *  one that must not be mentioned stays closed without a word. */
export function mayOpenChat(roomId: string, retry: () => void): boolean {
  if (isAbsentChat(roomId)) return false;
  if (!isHiddenChat(roomId) || isOpen.value) return true;
  opener?.(retry);
  return false;
}
