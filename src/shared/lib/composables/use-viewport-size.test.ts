// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { useViewportSize } from "./use-viewport-size";

describe("useViewportSize", () => {
  it("is read once for everybody, and again only when the window changes", () => {
    let width = 412, height = 915;
    const read = vi.fn(() => width);
    Object.defineProperty(window, "innerWidth", { configurable: true, get: read });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => height });

    const sizes = Array.from({ length: 50 }, () => useViewportSize());
    for (const size of sizes) expect(size).toEqual({ width: 412, height: 915 });
    expect(read).toHaveBeenCalledTimes(1);

    [width, height] = [915, 412]; // the phone is turned
    window.dispatchEvent(new Event("resize"));
    for (const size of sizes) expect(size).toEqual({ width: 915, height: 412 });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
