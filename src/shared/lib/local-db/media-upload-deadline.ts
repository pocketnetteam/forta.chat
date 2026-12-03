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

/**
 * Run `work` with a deadline that cancels it. `work` gets its own signal, which
 * aborts when the deadline passes or when `parent` aborts (the user's cancel).
 * On the deadline the call rejects with `"<label> timed out after <ms>ms"`, a
 * plain Error, so it is retried like any transport failure and never mistaken
 * for a cancel; a parent abort keeps whatever `work` rejects with.
 */
export function runWithDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(parent.reason);
  if (parent.aborted) controller.abort(parent.reason);
  else parent.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
      controller.abort();
    }, ms);
  });

  const running = work(controller.signal);
  // The losing side of the race must not surface as an unhandled rejection.
  running.catch(() => undefined);
  return Promise.race([running, deadline]).finally(() => {
    clearTimeout(timer);
    parent.removeEventListener("abort", onParentAbort);
  });
}
