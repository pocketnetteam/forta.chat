import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSourceLimit, FORWARD_SOURCE_LIMIT_MS } from "../forward-source-limit";

describe("createSourceLimit", () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it("is shared by all originals and renewed by each one that arrives", () => {
    const limit = createSourceLimit();
    vi.advanceTimersByTime(60_000);
    expect(limit.remainingMs()).toBe(FORWARD_SOURCE_LIMIT_MS - 60_000);
    limit.renew();
    expect(limit.remainingMs()).toBe(FORWARD_SOURCE_LIMIT_MS);
  });

  it("leaves enough time to read an original from this device when it has run out", () => {
    const limit = createSourceLimit();
    vi.advanceTimersByTime(FORWARD_SOURCE_LIMIT_MS + 1);
    expect(limit.remainingMs()).toBe(5000);
  });
});
