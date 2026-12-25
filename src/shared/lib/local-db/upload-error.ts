/**
 * Upload / media-send error classification for SyncEngine.
 *
 * In-attempt retries (uploadWithRetry) must not swallow deterministic
 * server failures or user aborts. Queue-level retries must also stop on
 * non-retryable HTTP failures (413 from nginx, etc.) — otherwise a 52 MB
 * video stuck behind "Request Entity Too Large" keeps spinning through
 * maxRetries with a permanent upload spinner.
 */

/** Stable sendError stored on LocalMessage for nginx/Matrix size rejections. */
export const SERVER_FILE_TOO_LARGE_ERROR = "HTTP 413 · File too large for the server";
export const MISSING_ATTACHMENT_ERROR = "Attachment blob not found";

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

/**
 * Deterministic server / client failures that must not be retried.
 * Substring-match on the bare message — same approach as downloads.
 * Digits must look like an HTTP status (preceded by "status" / start /
 * whitespace) so a filename like `meeting_403.mp3` does not match.
 */
export function isNonRetryableUploadError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message === MISSING_ATTACHMENT_ERROR ||
    /(?:status\s*|^|\s)(?:413|415|401|403)\b/i.test(err.message) ||
    /too large|payload too large|entity too large|M_TOO_LARGE/i.test(err.message)
  );
}

/** Errors the in-attempt upload loop must rethrow immediately. */
export function isUploadFatal(err: unknown): boolean {
  return isAbortError(err) || isNonRetryableUploadError(err);
}

/** True when sendError text (or a thrown Error message) is a size rejection. */
export function isFileTooLargeError(text: string | null | undefined): boolean {
  if (!text) return false;
  return (
    /(?:status\s*|^|\s)413\b/i.test(text) ||
    /too large|payload too large|entity too large|M_TOO_LARGE/i.test(text)
  );
}
