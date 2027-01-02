import { describe, it, expect } from "vitest";
import { describeSendError, errorKind, isRefusedByServer } from "./describe-send-error";
import { MISSING_ATTACHMENT_ERROR, SERVER_FILE_TOO_LARGE_ERROR } from "./upload-error";

describe("describeSendError", () => {
  it("keeps Matrix errcode and HTTP status", () => {
    const e = Object.assign(new Error("Forbidden"), { errcode: "M_FORBIDDEN", httpStatus: 403 });
    expect(describeSendError(e)).toBe("M_FORBIDDEN · HTTP 403 · Forbidden");
  });

  it("falls back to data.error when message is empty", () => {
    const e = Object.assign(new Error(""), { errcode: "M_LIMIT_EXCEEDED", data: { error: "Too many requests" } });
    expect(describeSendError(e)).toBe("M_LIMIT_EXCEEDED · Too many requests");
  });

  it("prefixes non-generic error names", () => {
    const e = new TypeError("x is undefined");
    expect(describeSendError(e)).toBe("TypeError: x is undefined");
  });

  it("handles strings, nullish and opaque objects", () => {
    expect(describeSendError("plain")).toBe("plain");
    expect(describeSendError(undefined)).toBe("Unknown error");
    expect(describeSendError({})).toBe("[object Object]");
  });

  it("normalizes HTTP 413 / too-large failures for the bubble", () => {
    expect(describeSendError(new Error("Upload failed: status 413"))).toBe(
      SERVER_FILE_TOO_LARGE_ERROR,
    );
    expect(describeSendError(new Error("Request Entity Too Large"))).toBe(
      SERVER_FILE_TOO_LARGE_ERROR,
    );
  });

  it("truncates very long messages", () => {
    const out = describeSendError(new Error("a".repeat(5000)));
    expect(out.length).toBeLessThanOrEqual(1001);
    expect(out.endsWith("…")).toBe(true);
  });
});

const matrixError = (errcode: string, httpStatus: number, text = "refused") =>
  Object.assign(new Error(`MatrixError: [${httpStatus}] ${text}`), { name: errcode, errcode, httpStatus });

describe("isRefusedByServer", () => {
  it.each([
    matrixError("M_FORBIDDEN", 403),
    matrixError("M_NOT_FOUND", 404),
    matrixError("M_TOO_LARGE", 413),
  ])("the chat server said no: $name", (e) => {
    expect(isRefusedByServer(describeSendError(e))).toBe(true);
  });

  it.each([
    matrixError("M_LIMIT_EXCEEDED", 429),
    matrixError("M_UNKNOWN_TOKEN", 401),
    matrixError("M_UNKNOWN", 503),
    Object.assign(new Error("Bad Gateway"), { httpStatus: 502 }),
    Object.assign(new Error("fetch failed"), { name: "ConnectionError" }),
    new Error("Send event timed out after 20000ms"),
  ])("may pass, or never came from the chat server: $message", (e) => {
    expect(isRefusedByServer(describeSendError(e))).toBe(false);
  });

  it("without an error there is no refusal", () => {
    expect(isRefusedByServer(undefined)).toBe(false);
  });
});

describe("errorKind — safe for a log the user passes on", () => {
  it("names the Matrix code and the HTTP status, not the server's text", () => {
    expect(errorKind(matrixError("M_FORBIDDEN", 403, "@olga:server is not in !room"))).toBe("M_FORBIDDEN HTTP 403");
  });

  it("names our own timeouts and fixed texts", () => {
    expect(errorKind(new Error("Send event timed out after 20000ms"))).toBe("Send event timed out after 20000ms");
    expect(errorKind(new Error("Media upload stalled for 60000ms"))).toBe("Media upload stalled for 60000ms");
    expect(errorKind(new Error(MISSING_ATTACHMENT_ERROR))).toBe(MISSING_ATTACHMENT_ERROR);
  });

  it("keeps only the name of anything else", () => {
    expect(errorKind(Object.assign(new Error("https://server/_matrix/send?text=hi"), { name: "ConnectionError" }))).toBe("ConnectionError");
    expect(errorKind(new Error("could not send \"hi Olga\""))).toBe("Error");
    expect(errorKind("hi Olga")).toBe("string");
    expect(errorKind(undefined)).toBe("undefined");
  });
});
