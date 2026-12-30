import { onScopeDispose, ref } from "vue";
import { getChatDb, isChatDbReady } from "@/shared/lib/local-db";
import type { RoomWait } from "@/shared/lib/local-db/sync-engine";

/** A message that waits longer than this is not just slow: tell the user. */
export const OUTBOX_STUCK_AFTER_MS = 20_000;
const POLL_INTERVAL_MS = 5_000;

/** Outgoing messages that wait too long. `stuckCount`: all chats, because the
 *  chat server is not connected (0 while it is). `roomWait`: only the open chat,
 *  while connected, with the reason; one chat can wait while others flow.
 *  Polled, see SyncEngine.getQueueHealth. */
export function useOutboxHealth(isConnected: () => boolean, activeRoomId: () => string | null) {
  const stuckCount = ref(0);
  const roomWait = ref<RoomWait | null>(null);
  let disposed = false;

  const check = async (): Promise<void> => {
    if (!isChatDbReady()) {
      stuckCount.value = 0;
      roomWait.value = null;
      return;
    }
    try {
      if (isConnected()) {
        stuckCount.value = 0;
        const roomId = activeRoomId();
        const wait = roomId ? await getChatDb().syncEngine.getRoomWait(roomId) : null;
        // A lone upload shows its own progress on the bubble. Messages queued
        // behind it do not say that they wait for the file.
        const show = wait && (wait.reason !== "upload" || wait.count > 1) && wait.ageMs >= OUTBOX_STUCK_AFTER_MS;
        if (!disposed) roomWait.value = show && activeRoomId() === roomId ? wait : null;
        return;
      }
      roomWait.value = null;
      const { pendingCount, oldestPendingAgeMs } = await getChatDb().syncEngine.getQueueHealth();
      if (disposed) return;
      stuckCount.value = (oldestPendingAgeMs ?? 0) >= OUTBOX_STUCK_AFTER_MS ? pendingCount : 0;
    } catch (e) {
      console.warn("[outbox-health] queue check failed:", e);
    }
  };

  void check();
  const timer = setInterval(() => { void check(); }, POLL_INTERVAL_MS);
  onScopeDispose(() => {
    disposed = true;
    clearInterval(timer);
  });

  return { stuckCount, roomWait, check };
}
