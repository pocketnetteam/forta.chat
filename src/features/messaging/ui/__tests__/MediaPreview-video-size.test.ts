import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * Android WebView sizes `<video>` to the poster when only max-* constraints
 * are set. BLANK_VIDEO_POSTER is 1×1, so the send-preview collapses to a
 * black 1×1 box. The video must be forced to fill its flex parent.
 */
const getSource = (): string =>
  readFileSync(resolve(__dirname, "../MediaPreview.vue"), "utf-8");

describe("MediaPreview — video preview sizing on Android WebView", () => {
  it("forces video to fill the preview area instead of max-only sizing", () => {
    const source = getSource();
    const videoTagStart = source.indexOf("<video");
    expect(videoTagStart).toBeGreaterThan(-1);
    const videoTagEnd = source.indexOf("/>", videoTagStart);
    const videoTag = source.slice(videoTagStart, videoTagEnd + 2);

    expect(videoTag).toContain('class="h-full w-full object-contain"');
    expect(videoTag).not.toMatch(/class="max-h-full max-w-full"/);
    expect(videoTag).toContain("autoplay");
    expect(videoTag).toContain("muted");
    expect(videoTag).toContain("playsinline");
  });
});
