import { create } from "qrcode";
import { describe, expect, it } from "vitest";
import { buildInviteUrl } from "@/shared/lib/invite-link";
import { drawCode } from "./draw-code";

describe("drawCode", () => {
  it("draws every square of the code, and no other", () => {
    const text = buildInviteUrl("PQ8AiCHJaTZAThr2TnpkQYDyVd1Hidq4PM");
    const { path, size } = drawCode(text);
    const drawn = Array.from({ length: size * size }, () => 0);
    for (const [, x, y, width] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      for (let i = 0; i < Number(width); i++) drawn[Number(y) * size + Number(x) + i]++;
    }
    const { data } = create(text, { errorCorrectionLevel: "M" }).modules;
    expect(drawn).toEqual(Array.from(data, Number));
    expect(path.replace(/M\d+ \d+h\d+v1h-\d+z/g, "")).toBe("");
  });

  it("keeps the squares of an invite link big enough for a small screen", () => {
    expect(drawCode(buildInviteUrl("PQ8AiCHJaTZAThr2TnpkQYDyVd1Hidq4PM")).size).toBeLessThanOrEqual(37);
  });
});
