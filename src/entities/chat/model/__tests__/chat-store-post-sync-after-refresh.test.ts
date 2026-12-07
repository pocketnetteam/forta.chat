// @vitest-environment happy-dom
/**
 * The one-time post-sync tasks (preload, preview polling, continuity checks,
 * unread sync, timestamp fix, encrypted-preview retries, room cleanup) used to
 * start on fixed delays right after the first full refresh was *launched* —
 * while that refresh (tens of seconds on a large account) was still running,
 * so they competed with it. A refresh failure also escaped as an unhandled
 * rejection. Now they are timed from the end of the refresh, the list still
 * appears at once, and a logout before the refresh ends schedules nothing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { hexEncode } from "@/shared/lib/matrix/functions";

// More than one 50-room chunk, so fullRoomRefresh yields mid-build.
const ROOM_COUNT = 51;

const mxRooms = Array.from({ length: ROOM_COUNT }, (_, i) => ({
  roomId: `!r${i}:s`,
  name: `Room ${i}`,
  selfMembership: "join",
  currentState: { getStateEvents: () => [] },
  getLiveTimeline: () => ({ getEvents: () => [] }),
  getUnreadNotificationCount: () => 0,
}));

const getRoomMembers = vi.fn(() => [
  { userId: `@${hexEncode("Meaddr")}:s`, membership: "join", rawDisplayName: "Me" },
]);
const kit = {
  client: { getUserId: () => "@me:s" },
  isTetatetChat: vi.fn(() => true),
  getRoomMembers,
};

const mockMatrixService = {
  getUserId: vi.fn(() => `@${hexEncode("Meaddr")}:s`),
  getRoom: vi.fn((id: string) => mxRooms.find((r) => r.roomId === id)),
  getRooms: vi.fn(() => mxRooms),
  isReady: vi.fn(() => true),
  getRoomAccountData: vi.fn(() => null),
  getIgnoredMatrixUserIds: vi.fn(() => [] as string[]),
  matrixId: vi.fn((id: string) => id),
  isMe: vi.fn(() => false),
  client: { pushRules: undefined },
};
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => mockMatrixService),
}));

// Hold fullRoomRefresh at its between-chunks yield until the test releases it.
let releaseYield: () => void = () => {};
let yieldGate: Promise<void> = Promise.resolve();
vi.mock("@/shared/lib/yield-to-main", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/yield-to-main")>()),
  yieldToMain: () => yieldGate,
}));

import { useChatStore } from "../chat-store";

/** getRooms() calls after the refresh read its rooms. Here only the
 *  preloadVisibleRooms post-sync task (500 ms) calls it; the others need a
 *  Dexie kit and return early. */
const postSyncGetRoomsCalls = () => mockMatrixService.getRooms.mock.calls.length - 1;

describe("chat-store — post-sync tasks start after the first full refresh", () => {
  let store: ReturnType<typeof useChatStore>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
    mockMatrixService.getRooms.mockClear();
    getRoomMembers.mockReset().mockImplementation(() => [
      { userId: `@${hexEncode("Meaddr")}:s`, membership: "join", rawDisplayName: "Me" },
    ]);
    yieldGate = new Promise<void>((resolve) => { releaseYield = resolve; });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store.setHelpers(kit as any, { rooms: {} } as any);
  });

  afterEach(() => {
    releaseYield();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("marks the list ready at once but waits for the refresh to schedule the tasks", async () => {
    store.refreshRoomsNow();
    expect(store.roomsInitialized).toBe(true);
    expect(store.initialSyncStatus).toBe("ready");

    // Refresh still held: no post-sync task may run, however long it takes.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(postSyncGetRoomsCalls()).toBe(0);

    releaseYield();
    await vi.waitFor(() => expect(store.rooms).toHaveLength(ROOM_COUNT));

    await vi.advanceTimersByTimeAsync(400);
    expect(postSyncGetRoomsCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(200); // preload, 500 ms after the refresh
    expect(postSyncGetRoomsCalls()).toBe(1);
  });

  it("a logout before the refresh ends schedules nothing", async () => {
    store.refreshRoomsNow();
    store.cleanup();

    releaseYield();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(postSyncGetRoomsCalls()).toBe(0);
  });

  it("logout cancels tasks already scheduled", async () => {
    store.refreshRoomsNow();
    releaseYield();
    await vi.waitFor(() => expect(store.rooms).toHaveLength(ROOM_COUNT));
    await vi.advanceTimersByTimeAsync(0);

    store.cleanup();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(postSyncGetRoomsCalls()).toBe(0);
  });

  it("a failed refresh is logged, not an unhandled rejection, and the tasks still run", async () => {
    getRoomMembers.mockImplementation(() => {
      throw new Error("members exploded");
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      store.refreshRoomsNow();
      releaseYield();
      await vi.advanceTimersByTimeAsync(600);

      expect(unhandled).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        "[chat-store] fullRoomRefresh failed:",
        expect.objectContaining({ message: "members exploded" }),
      );
      expect(postSyncGetRoomsCalls()).toBe(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
