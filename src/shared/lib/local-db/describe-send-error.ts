import { isFileTooLargeError, SERVER_FILE_TOO_LARGE_ERROR } from "./upload-error";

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
