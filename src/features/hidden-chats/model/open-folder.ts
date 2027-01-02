/** Opening the folder of hidden chats, and when it closes by itself. */
import { watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { appLocked } from "@/shared/lib/app-lock";
import { confirmPin } from "@/shared/lib/app-lock/pin-prompt";
import {
  hiddenFolderOpen,
  isHiddenChat,
  isOutOfSight,
  setHiddenFolderOpen,
  setHiddenFolderOpener,
} from "@/shared/lib/hidden-chats";
import { tRaw } from "@/shared/lib/i18n";
import { isVaultOn } from "@/shared/lib/vault";

/** Without a PIN the time away is only what the page sees of it, and a trip to the camera is one too. */
const UNPROTECTED_CLOSES_AFTER_MS = 5 * 60_000;

let isAsking = false;
let next: (() => void) | undefined;

/**
 * Ask for the PIN, open the folder and do what it was opened for (`then`: one of
 * the chats was tapped somewhere, and the question does not say why it comes).
 * `since`: a PIN entered after this moment counts (see `confirmPin`).
 */
export async function openHiddenFolder(then?: () => void, { since }: { since?: number } = {}): Promise<void> {
  if (hiddenFolderOpen.value) return then?.();
  next = then; // tapped again while the PIN is asked for: the later one counts
  if (isAsking) return;
  isAsking = true;
  const isRight = await confirmPin(tRaw(then ? "pin.enter" : "hiddenChats.enterPin"), { since });
  isAsking = false;
  if (!isRight) return;
  setHiddenFolderOpen(true);
  next?.();
}

/** Once for the running app. */
export function watchHiddenFolder(): () => void {
  const authStore = useAuthStore();
  const chatStore = useChatStore();
  const close = (): void => setHiddenFolderOpen(false);
  setHiddenFolderOpener((then) => void openHiddenFolder(then));

  const stops = [
    watch([appLocked, () => authStore.address], close, { flush: "sync" }),
    // Somebody has left the hidden chats for another one, by a notification or by forwarding.
    watch(() => chatStore.activeRoomId, (roomId) => { if (roomId && !isHiddenChat(roomId)) close(); }),
    // The folder was closed, or the open chat was hidden, perhaps in another tab of the browser.
    watch(
      () => !hiddenFolderOpen.value && !!chatStore.activeRoomId && isOutOfSight(chatStore.activeRoomId),
      (isExposed) => { if (isExposed) chatStore.setActiveRoom(null); },
      { flush: "sync", immediate: true },
    ),
  ];

  let leftAt = 0;
  const onVisibility = (): void => {
    if (document.hidden) leftAt = Date.now();
    else if (!isVaultOn() && Date.now() - leftAt >= UNPROTECTED_CLOSES_AFTER_MS) close();
  };
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    setHiddenFolderOpener(null);
    for (const stop of stops) stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
