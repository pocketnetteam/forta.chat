/**
 * Emit a short build id into the Vite bundle (`import.meta.env.VITE_BUILD_ID`)
 * and write `dist/version.json` so a long-lived web tab can detect a new deploy
 * before the next stale-chunk `import()` fails.
 */
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

/** @returns {string} Short git SHA, or a timestamp fallback when git is unavailable. */
export function resolveBuildId() {
  try {
    return execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return `t${Date.now()}`;
  }
}

/**
 * @param {string} buildId
 * @returns {import("vite").Plugin}
 */
export function emitVersionJson(buildId) {
  return {
    name: "forta-emit-version",
    apply: "build",
    writeBundle(options) {
      const outDir = options.dir ?? "dist";
      writeFileSync(
        path.join(outDir, "version.json"),
        `${JSON.stringify({ buildId })}\n`,
      );
    },
  };
}
