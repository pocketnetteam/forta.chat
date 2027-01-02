import { isFileTooLargeError, MISSING_ATTACHMENT_ERROR, SERVER_FILE_TOO_LARGE_ERROR } from "./upload-error";

/** Max length of a stored send-error description (keeps Dexie rows small). */
const MAX_SEND_ERROR_LENGTH = 1000;

/**
 * Human-readable one-line description of a send failure, stored on the
 * message (`LocalMessage.sendError`) so the user can see why it failed by
 * tapping the red (!) status icon. Includes Matrix `errcode` / HTTP status
 * when the error is a MatrixError — `String(e)` alone loses them.
 *
 * Size rejections (nginx 413 / M_TOO_LARGE) get a stable "HTTP 413 · …"
 * shape so the bubble can map them to `errors.send.serverFileTooLarge`.
 */
export function describeSendError(e: unknown): string {
  if (e === null || e === undefined) return "Unknown error";
  if (typeof e !== "object") {
    const raw = String(e);
    return truncate(isFileTooLargeError(raw) ? SERVER_FILE_TOO_LARGE_ERROR : raw);
  }

  const err = e as {
    name?: unknown;
    message?: unknown;
    errcode?: unknown;
    httpStatus?: unknown;
    data?: { error?: unknown };
  };
  const message =
    (typeof err.message === "string" && err.message) ||
    (typeof err.data?.error === "string" && err.data.error) ||
    "";
  if (
    err.httpStatus === 413 ||
    err.errcode === "M_TOO_LARGE" ||
    isFileTooLargeError(message)
  ) {
    return SERVER_FILE_TOO_LARGE_ERROR;
  }

  const parts: string[] = [];
  if (typeof err.errcode === "string" && err.errcode) parts.push(err.errcode);
  if (typeof err.httpStatus === "number") parts.push(`HTTP ${err.httpStatus}`);

  const name = typeof err.name === "string" && err.name !== "Error" ? err.name : "";
  const text = name && message ? `${name}: ${message}` : name || message;
  if (text) parts.push(text);

  return truncate(parts.length ? parts.join(" · ") : String(e));
}

function truncate(text: string): string {
  return text.length > MAX_SEND_ERROR_LENGTH ? `${text.slice(0, MAX_SEND_ERROR_LENGTH)}…` : text;
}

/** Matrix codes that say nothing about the message itself: rate limits, a
 *  session to renew, a server that has trouble of its own. */
const PASSING_ERRCODES = "UNKNOWN|UNKNOWN_TOKEN|MISSING_TOKEN|LIMIT_EXCEEDED";
const REFUSAL = new RegExp(`^M_(?!(?:${PASSING_ERRCODES})\\b)[A-Z_]+\\b`);

/** Whether a stored send error (see describeSendError) is the chat server's own
 *  "no": the same request gets the same answer, connection or not. */
export function isRefusedByServer(sendError: string | null | undefined): boolean {
  return !!sendError && (REFUSAL.test(sendError) || isFileTooLargeError(sendError));
}

/** Our own fixed texts (withTimeout, runWithDeadline), safe to log as they are. */
const OWN_TIMEOUT = /^[A-Za-z ()-]{1,40} (?:timed out after|stalled for) \d+ms$/;

/** The kind of a send failure for a log the user may pass on: Matrix code, HTTP
 *  status, error name or our own timeout. Never the free text of an error, which
 *  can hold addresses and names. */
export function errorKind(e: unknown): string {
  if (e === null || typeof e !== "object") return typeof e;
  const err = e as { name?: unknown; message?: unknown; errcode?: unknown; httpStatus?: unknown };
  const kind: string[] = [];
  if (typeof err.errcode === "string" && err.errcode) kind.push(err.errcode);
  if (typeof err.httpStatus === "number") kind.push(`HTTP ${err.httpStatus}`);
  if (typeof err.message === "string" && (OWN_TIMEOUT.test(err.message) || err.message === MISSING_ATTACHMENT_ERROR)) {
    kind.push(err.message);
  }
  if (kind.length === 0) kind.push(typeof err.name === "string" && err.name ? err.name : "Error");
  return kind.join(" ");
}
