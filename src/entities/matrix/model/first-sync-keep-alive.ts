import { registerPlugin } from "@capacitor/core";
import { isAndroid } from "@/shared/lib/platform";

interface SyncKeepAlivePlugin {
  /** Starts the service, or gives a running one more time (`renewed`). */
  start(): Promise<{ renewed?: boolean } | void>;
  stop(): Promise<void>;
}

const plugin = registerPlugin<SyncKeepAlivePlugin>("SyncKeepAlive");
const RENEW_INTERVAL_MS = 60_000;
/** undefined: this page has not asked. The service may run all the same, it
 *  outlives a page that was reloaded, and only the new page can end it. */
let running: boolean | undefined;
let askedAt = 0;

/**
 * Android cuts the network of an app seconds after it leaves the screen and
 * freezes its page five minutes after, which threw away a first /sync that had
 * been running for minutes. A foreground service prevents both until the first
 * sync is through, whatever happens to the SDK client meanwhile: started again
 * from the background it would be refused. It also ends by itself, 20 minutes
 * after the last sign of life (see SyncKeepAliveService).
 */
export function startFirstSyncKeepAlive(): void {
  if (!running) ask();
}

/** The sign of life: a part of the answer has arrived, or the load starts over
 *  after a long silence. A repeated request is none, it may fail for hours. */
export function firstSyncGoesOn(): void {
  if (Date.now() - askedAt >= RENEW_INTERVAL_MS) ask();
}

function ask(): void {
  if (!isAndroid) return;
  const known = running;
  running = true;
  askedAt = Date.now();
  plugin.start().then(
    (result) => { if (!known || !result?.renewed) console.info("[sync] keep-alive: running"); },
    (e: unknown) => {
      // Refused while the app is in the background; the next time it may be in front.
      running = undefined;
      console.warn("[sync] keep-alive: not started:", e);
    },
  );
}

export function stopFirstSyncKeepAlive(): void {
  if (!isAndroid || running === false) return;
  running = false;
  plugin.stop().then(
    () => console.info("[sync] keep-alive: ended"),
    (e: unknown) => console.warn("[sync] keep-alive: not ended:", e),
  );
}
