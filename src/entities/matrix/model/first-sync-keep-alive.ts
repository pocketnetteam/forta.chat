import { registerPlugin } from "@capacitor/core";
import { isAndroid } from "@/shared/lib/platform";

interface SyncKeepAlivePlugin {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const plugin = registerPlugin<SyncKeepAlivePlugin>("SyncKeepAlive");
let running = false;

/**
 * Android cuts the network of an app seconds after it leaves the screen, which
 * threw away a first /sync that had been running for minutes. A foreground
 * service holds the connection until the first sync is through; it also ends by
 * itself (see SyncKeepAliveService). Started once: a retry in the background
 * could not start it again.
 */
export function startFirstSyncKeepAlive(): void {
  if (!isAndroid || running) return;
  running = true;
  plugin.start().catch((e) => {
    running = false;
    console.warn("[sync] keep-alive not started:", e);
  });
}

export function stopFirstSyncKeepAlive(): void {
  if (!running) return;
  running = false;
  plugin.stop().catch((e) => console.warn("[sync] keep-alive not stopped:", e));
}
