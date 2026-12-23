import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("vite-emit-version", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("resolveBuildId returns a non-empty string", async () => {
    const { resolveBuildId } = await import("./vite-emit-version.mjs");
    const id = resolveBuildId();
    expect(id.length).toBeGreaterThan(0);
  });

  it("emitVersionJson writeBundle writes version.json with buildId", async () => {
    const { emitVersionJson } = await import("./vite-emit-version.mjs");
    const dir = mkdtempSync(path.join(tmpdir(), "forta-version-"));
    try {
      const plugin = emitVersionJson("abc1234");
      expect(plugin.apply).toBe("build");
      const writeBundle = plugin.writeBundle;
      if (typeof writeBundle !== "function") throw new Error("missing writeBundle");
      // Vite binds plugin hooks; call as the plugin object would.
      await writeBundle.call(plugin, { dir } as never, {} as never);
      const raw = readFileSync(path.join(dir, "version.json"), "utf8");
      expect(JSON.parse(raw)).toEqual({ buildId: "abc1234" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
