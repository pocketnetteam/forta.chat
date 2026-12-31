/**
 * Deadline for the media upload phase of SyncEngine.syncSendFile.
 *
 * A fixed 4-minute cap failed every attempt for a large file on a slow link
 * (a 30 MB video at ~100 KB/s needs 5 minutes) even with nothing wrong, and
 * the cap only stopped waiting: the XHR kept uploading while the retry started
 * a second copy beside it, so each attempt got less of the link than the last.
 */

/** Floor: a small file keeps the cap it always had. */
export const MEDIA_UPLOAD_TIMEOUT_MIN_MS = 4 * 60_000;
/** Ceiling: past this a stalled link is a failure, not a slow one. */
export const MEDIA_UPLOAD_TIMEOUT_MAX_MS = 30 * 60_000;
/** Slowest link we still wait out: poor mobile data or Tor. */
const MIN_UPLOAD_BYTES_PER_SEC = 32 * 1024;
/** Fixed allowance for connection setup and the server's answer. */
const UPLOAD_OVERHEAD_MS = 60_000;

/** Upload-phase deadline for a file of `sizeBytes`. */
export function mediaUploadTimeoutMs(sizeBytes: number): number {
  const needed = UPLOAD_OVERHEAD_MS + (Math.max(0, sizeBytes) / MIN_UPLOAD_BYTES_PER_SEC) * 1000;
  return Math.min(MEDIA_UPLOAD_TIMEOUT_MAX_MS, Math.max(MEDIA_UPLOAD_TIMEOUT_MIN_MS, Math.ceil(needed)));
}

/** Allow for proxies reporting 100% as soon as they accept the local copy. */
export function voiceUploadIdleMs(sizeBytes: number): number {
  return 30_000 + Math.ceil(Math.max(0, sizeBytes) * 1000 / MIN_UPLOAD_BYTES_PER_SEC);
}

/** Silence allowed in the middle of a transfer: some bytes left, more to go. */
const MID_TRANSFER_IDLE_MS = 60_000;
/** Slowest link behind a transport that reports nothing until the server has
 *  answered: a service worker that takes the body and sends it through Tor. */
const MIN_SILENT_UPLOAD_BYTES_PER_SEC = 8 * 1024;
/** From here on the number no longer follows the link: everything was handed
 *  over, or it is the Tor estimate, which stops at 95 % (tor-media-transfer.ts;
 *  its rounding can end just below that). */
const HANDED_OVER_SHARE = 0.94;

/** How long an upload may report no progress before it counts as stalled.
 *  Before the first byte and after the last one the transport may be silent for
 *  the whole transfer (see voiceUploadIdleMs), so the size decides there. */
export function uploadIdleMs(sizeBytes: number, loaded: number): number {
  const bySize = voiceUploadIdleMs(sizeBytes);
  if (loaded <= 0) {
    const silent = 30_000 + Math.ceil(Math.max(0, sizeBytes) * 1000 / MIN_SILENT_UPLOAD_BYTES_PER_SEC);
    return Math.max(bySize, Math.min(silent, MEDIA_UPLOAD_TIMEOUT_MIN_MS));
  }
  return loaded < sizeBytes * HANDED_OVER_SHARE ? Math.min(bySize, MID_TRANSFER_IDLE_MS) : bySize;
}

/** A timer this late was not running: Android froze the app in the background. */
const SUSPENDED_LATE_MS = 5_000;

/** setTimeout that forgives one suspension. A frozen app gets its overdue timers
 *  all at once on return, before the transfer had a chance to move. Only one: a
 *  hidden browser tab delays every timer, and a stall must still be found there. */
function startAwakeTimer(ms: number, onDue: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const arm = (forgive: boolean) => {
    const due = Date.now() + ms;
    timer = setTimeout(() => {
      if (forgive && Date.now() - due > SUSPENDED_LATE_MS) arm(false);
      else onDue();
    }, ms);
  };
  arm(true);
  return () => clearTimeout(timer);
}

export class MediaUploadTimeoutError extends Error {}

/** A deadline is a retryable transport failure. A parent abort is a user
 *  cancellation and releases the room even if the transfer ignores abort.
 *  Only moving bytes reset the optional idle clock; `isNewAttempt` starts it
 *  again for a transfer that begins from zero inside the same deadline. */
export async function runWithDeadline<T>(
  work: (signal: AbortSignal, progress: (loaded: number, isNewAttempt?: boolean) => void) => Promise<T>,
  parent: AbortSignal,
  ms: number,
  label: string,
  idleMs?: number | ((loaded: number) => number),
): Promise<T> {
  if (parent.aborted) throw new DOMException("Upload cancelled", "AbortError");
  const controller = new AbortController();
  let rejectGuard!: (error: Error) => void;
  const guard = new Promise<never>((_, reject) => { rejectGuard = reject; });
  const stop = (error: Error) => {
    rejectGuard(error);
    controller.abort();
  };
  const onParentAbort = () => stop(new DOMException("Upload cancelled", "AbortError"));
  parent.addEventListener("abort", onParentAbort, { once: true });
  const stopDeadline = startAwakeTimer(ms, () => stop(new MediaUploadTimeoutError(`${label} timed out after ${ms}ms`)));
  let stopIdle: (() => void) | undefined;
  let lastLoaded = -1;
  let isSettled = false;
  const progress = (loaded: number, isNewAttempt = false) => {
    // A lower number is progress too: a repeated POST starts from zero.
    if (!idleMs || isSettled || controller.signal.aborted || (loaded === lastLoaded && !isNewAttempt)) return;
    lastLoaded = loaded;
    stopIdle?.();
    const limit = typeof idleMs === "function" ? idleMs(loaded) : idleMs;
    stopIdle = startAwakeTimer(limit, () => stop(new MediaUploadTimeoutError(`${label} stalled for ${limit}ms`)));
  };
  progress(0);
  try {
    return await Promise.race([work(controller.signal, progress), guard]);
  } finally {
    isSettled = true;
    stopDeadline();
    stopIdle?.();
    parent.removeEventListener("abort", onParentAbort);
  }
}
