import { describe, it, expect } from "vitest";
import { isOverUploadLimit, MAX_UPLOAD_BYTES } from "./media-upload-limit";

describe("media-upload-limit", () => {
  it("caps uploads at 25 MiB", () => {
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
    expect(isOverUploadLimit(MAX_UPLOAD_BYTES)).toBe(false);
    expect(isOverUploadLimit(MAX_UPLOAD_BYTES + 1)).toBe(true);
    expect(isOverUploadLimit(52 * 1024 * 1024)).toBe(true);
  });
});
