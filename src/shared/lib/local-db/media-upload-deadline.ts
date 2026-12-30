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

/** How long an upload may report no progress before it counts as stalled.
 *  Before the first byte and after the last one the transport may be silent for
 *  the whole transfer (see voiceUploadIdleMs), so the size decides there. */
export function uploadIdleMs(sizeBytes: number, loaded: number): number {
  const bySize = voiceUploadIdleMs(sizeBytes);
  return loaded > 0 && loaded < sizeBytes ? Math.min(bySize, MID_TRANSFER_IDLE_MS) : bySize;
}

export class MediaUploadTimeoutError extends Error {}

/** A deadline is a retryable transport failure. A parent abort is a user
 *  cancellation and releases the room even if the transfer ignores abort.
 *  Only advancing bytes reset the optional idle clock. */
export async function runWithDeadline<T>(
  work: (signal: AbortSignal, progress: (loaded: number) => void) => Promise<T>,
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
  const timer = setTimeout(() => stop(new MediaUploadTimeoutError(`${label} timed out after ${ms}ms`)), ms);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastLoaded = -1;
  const progress = (loaded: number) => {
    if (!idleMs || loaded <= lastLoaded || controller.signal.aborted) return;
    lastLoaded = loaded;
    clearTimeout(idleTimer);
    const limit = typeof idleMs === "function" ? idleMs(loaded) : idleMs;
    idleTimer = setTimeout(() => stop(new MediaUploadTimeoutError(`${label} stalled for ${limit}ms`)), limit);
  };
  progress(0);
  try {
    return await Promise.race([work(controller.signal, progress), guard]);
  } finally {
    lastLoaded = Infinity;
    clearTimeout(timer);
    clearTimeout(idleTimer);
    parent.removeEventListener("abort", onParentAbort);
  }
}
