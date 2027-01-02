import { describe, it, expect } from "vitest";
import { resolveForwardTextBody } from "./forward-text-body";

describe("resolveForwardTextBody", () => {
  it("forwards the original text", () => {
    expect(resolveForwardTextBody("привет", "preview")).toBe("привет");
  });

  it("falls back to the preview text when the forwarded content is empty", () => {
    expect(resolveForwardTextBody("", "...")).toBe("...");
    expect(resolveForwardTextBody(undefined, "...")).toBe("...");
  });
});
