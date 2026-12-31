const DRAFT_PREFIX = "bastyon-chat:draft:";
const LEGACY_KEY = "bastyon-chat:drafts";

// One-time migration from legacy single-key format to per-room keys
let migrated = false;

/** @internal Reset migration flag — for tests only */
export function _resetMigration() { migrated = false; }

function migrateLegacy() {
  if (migrated) return;
  migrated = true;
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return;
    const drafts: Record<string, string> = JSON.parse(raw);
    for (const [roomId, text] of Object.entries(drafts)) {
      if (text?.trim()) localStorage.setItem(DRAFT_PREFIX + roomId, text);
    }
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // ignore corrupt legacy data
  }
}

export function getDraft(roomId: string): string {
  migrateLegacy();
  return localStorage.getItem(DRAFT_PREFIX + roomId) ?? "";
}

export function saveDraft(roomId: string, text: string) {
  migrateLegacy();
  if (text.trim()) {
    localStorage.setItem(DRAFT_PREFIX + roomId, text);
  } else {
    localStorage.removeItem(DRAFT_PREFIX + roomId);
  }
}

export function clearDraft(roomId: string) {
  localStorage.removeItem(DRAFT_PREFIX + roomId);
}

export const putInFront = (unsent: string, typedSince: string): string =>
  typedSince.trim() ? `${unsent}\n${typedSince}` : unsent;

type ReturnListener = (roomId: string, unsent: string) => void;
const returnListeners = new Set<ReturnListener>();

/** A text that could not be sent goes back to its chat, in front of what the user
 *  has typed there since. On the screen first: with no space left, saving throws. */
export function returnToDraft(roomId: string, unsent: string) {
  for (const listener of returnListeners) listener(roomId, unsent);
  saveDraft(roomId, putInFront(unsent, getDraft(roomId)));
}

/** For the text field on screen. It need not be the one the text was sent from: the
 *  chat may have been left and opened again meanwhile. Returns how to unsubscribe. */
export function onReturnedToDraft(listener: ReturnListener): () => void {
  returnListeners.add(listener);
  return () => { returnListeners.delete(listener); };
}

export function clearAllDrafts() {
  const toRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(DRAFT_PREFIX)) toRemove.push(key);
  }
  for (const key of toRemove) localStorage.removeItem(key);
  // Also remove legacy key if somehow still present
  localStorage.removeItem(LEGACY_KEY);
}
