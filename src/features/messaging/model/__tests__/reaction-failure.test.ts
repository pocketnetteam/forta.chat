// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { makeRoom } from "@/test-utils";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, seedRoom, waitTicks,
  type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { EventWriter } from "@/shared/lib/local-db/event-writer";
import { UserRepository } from "@/shared/lib/local-db/user-repository";
import type { LocalMessage } from "@/shared/lib/local-db/schema";

const matrix = vi.hoisted(() => ({
  ready: true,
  isReady: () => matrix.ready,
  sendReaction: vi.fn<(room: string, id: string, emoji: string) => Promise<string>>(),
  redactEvent: vi.fn<(room: string, id: string) => Promise<void>>(),
  getRoom: () => null, getUserId: () => "@me:s", getSyncState: () => "SYNCING", getRooms: () => [], getRoomAccountData: () => null,
  getIgnoredMatrixUserIds: () => [], matrixId: (id: string) => id, isMe: () => false,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => matrix, MatrixClientService: vi.fn(), resetMatrixClientService: vi.fn(),
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: "me" }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: vi.fn() }) }));

import { useChatStore } from "@/entities/chat";
import { MessageType } from "@/entities/chat/model/types";
import { useMessages } from "../use-messages";

describe("a reaction the server does not take", () => {
  let h: OutboundHarness;
  let scope: ReturnType<typeof effectScope>;
  let store: ReturnType<typeof useChatStore>;
  let toggleReaction: ReturnType<typeof useMessages>["toggleReaction"];

  const row = (over: Partial<LocalMessage> = {}): LocalMessage => ({
    eventId: "$m", clientId: "srv_$m", roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "hi", timestamp: 1,
    type: MessageType.text, status: "synced", version: 1, softDeleted: false, ...over,
  });
  /** What the message shows once everything is saved. */
  const reactions = async () => {
    await waitTicks(20);
    const saved = (await h.messages.getByEventId("$m"))?.reactions ?? {};
    return Object.fromEntries(Object.entries(saved).map(([emoji, r]) => [emoji, r.myEventId]));
  };
  const open = async (message: LocalMessage) => {
    await h.db.messages.add(message);
    store.setActiveRoom(DEFAULT_ROOM_ID);
    await vi.waitFor(() => expect(store.activeMessages).toHaveLength(1));
  };

  beforeEach(async () => {
    for (const level of ["error", "warn", "info", "log"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    matrix.ready = true;
    // Without a network, fetch fails before Dexie has saved what was shown.
    matrix.sendReaction.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
    matrix.redactEvent.mockReset().mockResolvedValue(undefined);
    toast.mockClear();
    h = createOutboundHarness();
    await h.db.open();
    await seedRoom(h.db);
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
    store.rooms = [makeRoom({ id: DEFAULT_ROOM_ID })];
    store.setChatDbKit({
      db: h.db, messages: h.messages, rooms: h.rooms, syncEngine: h.engine,
      eventWriter: new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never)),
    } as never);
    vi.spyOn(store, "loadRoomMessages").mockResolvedValue(undefined);
    scope = effectScope();
    ({ toggleReaction } = scope.run(useMessages)!);
  });
  afterEach(async () => {
    scope.stop();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  it("does not stay on the message", async () => {
    await open(row());
    await toggleReaction("$m", "👍");
    expect(await reactions()).toEqual({});
    expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
  });

  it("is shown again when it could not be taken back", async () => {
    matrix.redactEvent.mockRejectedValue(new TypeError("Failed to fetch"));
    await open(row({ reactions: { "👍": { count: 1, users: ["me"], myEventId: "$mine" } } }));
    await toggleReaction("$m", "👍");
    expect(await reactions()).toEqual({ "👍": "$mine" });
  });

  it("is not kept next to the old one, which is gone on the server", async () => {
    await open(row({ reactions: { "👍": { count: 1, users: ["me"], myEventId: "$mine" } } }));
    await toggleReaction("$m", "❤️");
    expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$mine");
    expect(await reactions()).toEqual({});
  });

  it("is refused aloud while the chat server is not reachable", async () => {
    matrix.ready = false;
    await open(row());
    await toggleReaction("$m", "👍");
    expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
    expect(matrix.sendReaction).not.toHaveBeenCalled();
    expect(await reactions()).toEqual({});
  });

  it("is refused aloud on a message that has not left yet", async () => {
    await open(row({ eventId: null, clientId: "waiting", status: "pending" }));
    await toggleReaction("waiting", "👍");
    expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
    expect(matrix.sendReaction).not.toHaveBeenCalled();
  });
});
