// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { useChatStore } from "./chat-store";
import { makeRoom, makeMsg } from "@/test-utils";
import { setAppLocked } from "@/shared/lib/app-lock";

// ── Mocks ─────────────────────────────────────────────────────────
vi.mock("@/shared/lib/cache/chat-cache", () => ({
  cacheRooms: vi.fn(() => Promise.resolve()),
  getCachedRooms: vi.fn(() => Promise.resolve([])),
  cacheMessages: vi.fn(() => Promise.resolve()),
  getCachedMessages: vi.fn(() => Promise.resolve([])),
  getCacheTimestamp: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/shared/lib/platform", () => ({
  get isNative() { return (globalThis as any).__TEST_IS_NATIVE ?? false; },
  isAndroid: false,
  isIOS: false,
  isElectron: false,
  isWeb: true,
  currentPlatform: "web" as const,
}));

// On a phone the store imports it lazily: the real one can arrive after the test
// environment is gone.
vi.mock("@capacitor/app", () => ({ App: { addListener: vi.fn() } }));

const mockSendReadReceipt = vi.fn(async () => true);

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => ({
    isReady: () => true,
    getUserId: () => "@mock:s",
    getSyncState: () => "SYNCING",
    getRoom: vi.fn((roomId: string) => ({
      roomId,
      getLiveTimeline: () => ({
        getEvents: () => [
          {
            getTs: () => 1000,
            event: { origin_server_ts: 1000, event_id: "$ev1" },
          },
          {
            getTs: () => 2000,
            event: { origin_server_ts: 2000, event_id: "$ev2" },
          },
          {
            getTs: () => 3000,
            event: { origin_server_ts: 3000, event_id: "$ev3" },
          },
        ],
      }),
    })),
    getRooms: () => [],
    sendReadReceipt: mockSendReadReceipt,
  })),
}));

function makeMinimalChatDbKit(markAsReadImpl: (roomId: string, ts: number) => Promise<boolean>) {
  return {
    rooms: {
      markAsRead: markAsReadImpl,
      getAllRooms: vi.fn(async () => []),
      observeRoomChanges: vi.fn(() => () => {}),
    },
    eventWriter: { enableBatching: vi.fn() },
  };
}

/** Advance coalescing timer (100ms) and flush microtasks */
async function flushCoalescing() {
  vi.advanceTimersByTime(150);
  await new Promise<void>((r) => { queueMicrotask(r); });
  await new Promise<void>((r) => { queueMicrotask(r); });
}

describe("receipt throttling", () => {
  let store: ReturnType<typeof useChatStore>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Ensure document.visibilityState returns "visible" for sendReadReceiptIfVisible
    vi.stubGlobal("document", {
      ...document,
      visibilityState: "visible",
      addEventListener: document.addEventListener.bind(document),
      removeEventListener: document.removeEventListener.bind(document),
    });
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
    store.addRoom(makeRoom({ id: "!r1:s" }));
    store.addMessage("!r1:s", makeMsg({ roomId: "!r1:s", timestamp: 1000 }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends receipt on first call", async () => {
    await store.advanceInboundWatermark("!r1:s", 1000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);
  });

  it("does not send receipt when Dexie watermark did not advance (duplicate ts)", async () => {
    let lastInboundTs = 0;
    const kit = makeMinimalChatDbKit(async (_roomId: string, ts: number) => {
      if (ts <= lastInboundTs) return false;
      lastInboundTs = ts;
      return true;
    });
    store.setChatDbKit(kit as any);

    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    mockSendReadReceipt.mockClear();
    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    expect(mockSendReadReceipt).not.toHaveBeenCalled();
  });

  it("sends receipt when Dexie did not advance but server read marker was never sent", async () => {
    const kit = makeMinimalChatDbKit(async () => false);
    store.setChatDbKit(kit as any);

    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    mockSendReadReceipt.mockClear();
    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    expect(mockSendReadReceipt).not.toHaveBeenCalled();
  });

  it("throttles rapid calls within cooldown window", async () => {
    await store.advanceInboundWatermark("!r1:s", 1000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    // Within 3s cooldown — queued, not sent
    await store.advanceInboundWatermark("!r1:s", 2000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);
  });

  it("allows receipt after cooldown expires", async () => {
    await store.advanceInboundWatermark("!r1:s", 1000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3100);

    await store.advanceInboundWatermark("!r1:s", 2000);
    await flushCoalescing();
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(2);
  });

  it("different rooms have independent cooldowns", async () => {
    store.addRoom(makeRoom({ id: "!r2:s" }));

    await store.advanceInboundWatermark("!r1:s", 1000);
    await flushCoalescing();

    // Room change flushes previous room immediately + starts coalescing for new room
    await store.advanceInboundWatermark("!r2:s", 1000);
    await flushCoalescing();

    expect(mockSendReadReceipt).toHaveBeenCalledTimes(2);
  });

  it("reads nothing behind the PIN lock, although the chat is open there", async () => {
    setAppLocked(true);
    await store.advanceInboundWatermark("!r1:s", 3000);
    await flushCoalescing();
    setAppLocked(false);
    await flushCoalescing();
    expect(mockSendReadReceipt).not.toHaveBeenCalled();
  });

  it("sends receipt on native even when document.visibilityState is hidden", async () => {
    // Simulate native platform where visibilityState is unreliable
    (globalThis as any).__TEST_IS_NATIVE = true;
    vi.stubGlobal("document", {
      ...document,
      visibilityState: "hidden", // would normally block sending
      addEventListener: document.addEventListener.bind(document),
      removeEventListener: document.removeEventListener.bind(document),
    });

    // Re-create store to pick up the new isNative value
    setActivePinia(createTestingPinia({ stubActions: false }));
    const nativeStore = useChatStore();
    nativeStore.addRoom(makeRoom({ id: "!r1:s" }));
    nativeStore.addMessage("!r1:s", makeMsg({ roomId: "!r1:s", timestamp: 1000 }));

    await nativeStore.advanceInboundWatermark("!r1:s", 1000);
    await flushCoalescing();

    // Should send even though visibilityState is "hidden"
    expect(mockSendReadReceipt).toHaveBeenCalledTimes(1);

    // Cleanup
    delete (globalThis as any).__TEST_IS_NATIVE;
  });
});
