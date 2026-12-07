import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logCatch } from "./log-catch";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logCatch", () => {
  it("logs a module-prefixed warning with the error", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new Error("boom");

    logCatch("[local-db] Stuck media recovery")(error);

    expect(warn).toHaveBeenCalledWith("[local-db] Stuck media recovery failed:", error);
  });

  it("swallows the rejection like .catch(() => {}) — the chain resolves to undefined", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await Promise.reject(new Error("x")).catch(logCatch("[t] step"));

    expect(result).toBeUndefined();
  });

  it("lets a later step of the chain run", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = vi.fn();

    await Promise.reject(new Error("x")).catch(logCatch("[t] first")).then(next);

    expect(next).toHaveBeenCalledOnce();
  });

  it("modules on the boot/sync path have no bare .catch(() => {})", () => {
    // A silent catch must say why (`.catch(() => { /* reason */ })`) or log.
    // The one allowed bare catch only stops an early unhandled rejection of a
    // promise that is awaited later; its reason is in the comment above it.
    const ALLOWED: Record<string, number> = { "src/entities/auth/model/stores.ts": 1 };
    const files = [
      "src/shared/lib/local-db/index.ts",
      "src/entities/chat/model/chat-store.ts",
      "src/entities/auth/model/stores.ts",
      "src/entities/matrix/model/matrix-crypto.ts",
    ];
    const counts = Object.fromEntries(
      files.map((f) => [f, readFileSync(join(process.cwd(), f), "utf8").split(".catch(() => {})").length - 1]),
    );
    expect(counts).toEqual(Object.fromEntries(files.map((f) => [f, ALLOWED[f] ?? 0])));
  });

  it("does not log when the promise resolves", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await Promise.resolve(1).catch(logCatch("[t] step"));

    expect(warn).not.toHaveBeenCalled();
  });
});
