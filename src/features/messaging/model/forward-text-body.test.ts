import { describe, it, expect } from "vitest";
import { resolveForwardTextBody } from "./forward-text-body";

describe("resolveForwardTextBody", () => {
  it("uses the forwarded text when nothing is typed", () => {
    expect(resolveForwardTextBody("", "привет", "привет")).toBe("привет");
  });

  it("uses the typed text when the user wrote something", () => {
    expect(resolveForwardTextBody("my comment", "привет", "привет")).toBe("my comment");
  });

  // Regression: a stray "\n" in the input made Send a silent no-op on Android.
  it.each(["\n", " ", "\t\n  "])("ignores whitespace-only input %j", (typed) => {
    expect(resolveForwardTextBody(typed, "привет", "привет")).toBe("привет");
  });

  it("falls back to the preview text when the forwarded content is empty", () => {
    expect(resolveForwardTextBody("\n", "", "...")).toBe("...");
    expect(resolveForwardTextBody("", undefined, "...")).toBe("...");
  });
});
