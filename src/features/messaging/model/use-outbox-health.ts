import { onScopeDispose, ref } from "vue";
import { getChatDb, isChatDbReady } from "@/shared/lib/local-db";

/** A message that waits longer than this is not just slow: tell the user. */
export const OUTBOX_STUCK_AFTER_MS = 20_000;
const POLL_INTERVAL_MS = 5_000;

/** How many outgoing messages are waiting because the chat server is not
 *  connected. 0 while everything flows. Polled, see SyncEngine.getQueueHealth. */
export function useOutboxHealth(isConnected: () => boolean) {
  const stuckCount = ref(0);
  let disposed = false;

  const check = async (): Promise<void> => {
    if (isConnected() || !isChatDbReady()) {
      stuckCount.value = 0;
      return;
    }
    try {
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

  return { stuckCount, check };
}
