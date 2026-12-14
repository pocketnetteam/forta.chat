import { describe, it, expect } from "vitest";
import {
  isAbortError,
  isFileTooLargeError,
  isNonRetryableUploadError,
  isUploadFatal,
} from "./upload-error";

describe("upload-error", () => {
  it("treats XHR 413 status text as non-retryable and fatal", () => {
    const err = new Error("Upload failed: status 413");
    expect(isNonRetryableUploadError(err)).toBe(true);
    expect(isUploadFatal(err)).toBe(true);
    expect(isAbortError(err)).toBe(false);
  });

  it("treats nginx Request Entity Too Large wording as non-retryable", () => {
    const err = new Error("Request Entity Too Large");
    expect(isNonRetryableUploadError(err)).toBe(true);
    expect(isFileTooLargeError(err.message)).toBe(true);
  });

  it("does not treat a filename containing 403 as fatal", () => {
    const err = new Error("failed to open meeting_403.mp3");
    expect(isNonRetryableUploadError(err)).toBe(false);
  });

  it("treats AbortError as fatal for the in-attempt loop but not as a size error", () => {
    const err = new DOMException("Upload cancelled", "AbortError");
    expect(isAbortError(err)).toBe(true);
    expect(isUploadFatal(err)).toBe(true);
    expect(isNonRetryableUploadError(err)).toBe(false);
  });
});
