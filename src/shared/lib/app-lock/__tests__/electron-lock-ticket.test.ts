import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "../../../../..");
const { createLockTicket } = createRequire(import.meta.url)(resolve(root, "electron/lock-ticket.cjs")) as {
  createLockTicket: () => { put: (value: unknown) => boolean; take: () => string | null };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the lock ticket of the desktop app", () => {
  it("is given out once and only for half a minute", () => {
    const ticket = createLockTicket();
    expect(ticket.take()).toBeNull();
    expect(ticket.put("keys")).toBe(true);
    expect(ticket.take()).toBe("keys");
    expect(ticket.take()).toBeNull();
    ticket.put("keys");
    vi.advanceTimersByTime(29_000);
    expect(ticket.take()).toBe("keys");
    ticket.put("keys");
    vi.advanceTimersByTime(30_000);
    expect(ticket.take()).toBeNull();
  });

  it("takes nothing but a text of sensible length, and forgets the one before", () => {
    const ticket = createLockTicket();
    ticket.put("old");
    for (const value of [null, "", 5, "x".repeat(100_001)]) expect(ticket.put(value)).toBe(false);
    expect(ticket.take()).toBeNull();
  });

  it("is reachable from the page of the app only", () => {
    const main = readFileSync(resolve(root, "electron/main.cjs"), "utf8");
    expect(main).toMatch(/handle\("lock:put-ticket", \(event, ticket\) => isAppFrame\(event\) &&/);
    expect(main).toMatch(/handle\("lock:take-ticket", \(event\) => \(isAppFrame\(event\) \?/);
  });
});
