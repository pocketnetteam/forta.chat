import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import type { RoomWait } from "@/shared/lib/local-db/sync-engine";

const engine = {
  getQueueHealth: vi.fn(async () => ({ pendingCount: 3, oldestPendingAgeMs: 30_000 })),
  getRoomWait: vi.fn<(roomId: string) => Promise<RoomWait | null>>(async () => null),
};
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  getChatDb: () => ({ syncEngine: engine }),
}));

import { useOutboxHealth } from "../use-outbox-health";

describe("useOutboxHealth", () => {
  let scope: EffectScope;
  beforeEach(() => { scope = effectScope(); });
  afterEach(() => scope.stop());

  const run = async (connected: boolean, wait: RoomWait | null) => {
    engine.getRoomWait.mockResolvedValue(wait);
    const health = scope.run(() => useOutboxHealth(() => connected, () => "!a:server"))!;
    await health.check();
    return health;
  };

  it("counts all chats while the chat server is not connected", async () => {
    const h = await run(false, { count: 1, ageMs: 60_000, reason: "keys" });
    expect([h.stuckCount.value, h.roomWait.value]).toEqual([3, null]);
  });

  it.each([
    ["a slow key lookup", { count: 1, ageMs: 25_000, reason: "keys" }, true],
    ["a wait that is still short", { count: 1, ageMs: 5_000, reason: "keys" }, false],
    ["a lone upload, which has its own progress", { count: 1, ageMs: 60_000, reason: "upload" }, false],
    ["messages behind an upload", { count: 2, ageMs: 60_000, reason: "upload" }, true],
  ] as [string, RoomWait, boolean][])("while connected: %s", async (_name, wait, shown) => {
    const h = await run(true, wait);
    expect(h.stuckCount.value).toBe(0);
    expect(h.roomWait.value).toEqual(shown ? wait : null);
  });
});
