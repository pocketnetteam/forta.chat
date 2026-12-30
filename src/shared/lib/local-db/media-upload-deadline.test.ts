import { describe, it, expect, vi, afterEach } from "vitest";
import {
  MEDIA_UPLOAD_TIMEOUT_MAX_MS,
  MEDIA_UPLOAD_TIMEOUT_MIN_MS,
  mediaUploadTimeoutMs,
  runWithDeadline,
  uploadIdleMs,
  voiceUploadIdleMs,
} from "./media-upload-deadline";

const MB = 1024 * 1024;

/** Work that never settles until its signal aborts — a stalled upload. */
function stalledWork() {
  const seen: { signal?: AbortSignal } = {};
  const work = vi.fn((signal: AbortSignal) => {
    seen.signal = signal;
    return new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Upload cancelled", "AbortError")));
    });
  });
  return { work, seen };
}

describe("mediaUploadTimeoutMs", () => {
  it("keeps the old 4-minute cap for small files", () => {
    expect(mediaUploadTimeoutMs(0)).toBe(MEDIA_UPLOAD_TIMEOUT_MIN_MS);
    expect(mediaUploadTimeoutMs(500 * 1024)).toBe(MEDIA_UPLOAD_TIMEOUT_MIN_MS);
  });

  it("gives a large video enough time on a slow link", () => {
    // Regression: 30 MB at ~100 KB/s needs ~5 min and failed every attempt
    // against the fixed 4-minute cap.
    const ms = mediaUploadTimeoutMs(30 * MB);
    expect(ms).toBeGreaterThan((30 * MB / (100 * 1024)) * 1000);
    expect(ms).toBeGreaterThan(MEDIA_UPLOAD_TIMEOUT_MIN_MS);
  });

  it("grows with size and stops at the ceiling", () => {
    expect(mediaUploadTimeoutMs(20 * MB)).toBeGreaterThan(mediaUploadTimeoutMs(10 * MB));
    expect(mediaUploadTimeoutMs(2_000 * MB)).toBe(MEDIA_UPLOAD_TIMEOUT_MAX_MS);
  });
});

describe("runWithDeadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows advancing bytes on a slow voice upload but repeated identical progress cannot keep it alive", async () => {
    vi.useFakeTimers();
    const idleMs = voiceUploadIdleMs(256 * 1024);
    expect(idleMs).toBe(38_000);
    const parent = new AbortController();
    let progress!: (bytes: number) => void;
    const result = runWithDeadline((_signal, report) => {
      progress = report;
      return new Promise<never>(() => {});
    }, parent.signal, 240_000, "Media upload", idleMs);
    const assertion = expect(result).rejects.toThrow("Media upload stalled for 38000ms");
    await vi.advanceTimersByTimeAsync(30_000);
    progress(100);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(2);
    progress(100);
    await vi.advanceTimersByTimeAsync(8_000);
    await assertion;
    progress(200);
    expect(vi.getTimerCount()).toBe(0);
    expect(parent.signal.aborted).toBe(false);
  });

  it("aborts the work and rejects with a timeout error when the deadline passes", async () => {
    vi.useFakeTimers();
    const { work, seen } = stalledWork();
    const parent = new AbortController();

    const result = runWithDeadline(work, parent.signal, 1_000, "Media upload");
    const assertion = expect(result).rejects.toThrow("Media upload timed out after 1000ms");
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;

    // The request itself is cancelled, so a retry does not upload beside it.
    expect(seen.signal?.aborted).toBe(true);
    // The user's cancel signal is untouched: a timeout is not a cancel.
    expect(parent.signal.aborted).toBe(false);
  });

  it("passes the user's cancel through as the work's own rejection", async () => {
    const { work, seen } = stalledWork();
    const parent = new AbortController();

    const result = runWithDeadline(work, parent.signal, 60_000, "Media upload");
    parent.abort();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(seen.signal?.aborted).toBe(true);
  });

  it("resolves with the work's result and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const result = await runWithDeadline(
      async () => "mxc://server/ok",
      new AbortController().signal,
      1_000,
      "Media upload",
    );
    expect(result).toBe("mxc://server/ok");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("uploadIdleMs", () => {
  it("gives up on a transfer frozen in the middle after a minute, whatever the size", () => {
    expect(uploadIdleMs(25 * MB, 1 * MB)).toBe(60_000);
  });

  it("allows for transports that are silent before the first and after the last byte", () => {
    expect(uploadIdleMs(25 * MB, 0)).toBe(voiceUploadIdleMs(25 * MB));
    expect(uploadIdleMs(25 * MB, 25 * MB)).toBe(voiceUploadIdleMs(25 * MB));
  });
});
