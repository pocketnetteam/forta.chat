// @vitest-environment happy-dom
/**
 * The chat list while the newest chats are there and the first /sync still runs,
 * and how the account takes their place: the real SDK, MatrixClientService, chat
 * store, SyncEngine and Dexie against a simulated Synapse, on a virtual clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import {
  advance, freshPhone, muteConsole, settle, startApp, untilLoaded, useVirtualClock, type App,
} from "@/entities/matrix/model/__tests__/first-sync-harness";
import { BUILD_MS, CHATS, MY_ADDRESS, QuickServer } from "@/entities/matrix/model/__tests__/quick-start-server";
import { useAuthStore } from "@/entities/auth/model/stores";
import { MatrixKit } from "@/entities/matrix/model/matrix-kit";
import { closeChatDb, deleteChatDb, initChatDb, type ChatDbKit, type LocalMessage } from "@/shared/lib/local-db";

let app: App;
vi.mock("@/entities/matrix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/entities/matrix")>()),
  getMatrixClientService: () => app.service,
}));
import { useChatStore } from "../chat-store";

const GROUP = "!r38:hs";

describe("the chat list, from the newest chats to the whole account", () => {
  let store: ReturnType<typeof useChatStore>;
  let kit: ChatDbKit;

  /** Opens the app, as stores.ts does. */
  const open = async (server: QuickServer, { quick = true } = {}) => {
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
    (useAuthStore() as { address: string | null }).address = MY_ADDRESS;
    kit = initChatDb(MY_ADDRESS, async () => undefined, undefined, undefined, undefined, () => app.service.getUserId());
    app = await startApp(server, (service) => {
      app = { service } as App;
      store.setHelpers(new MatrixKit(service), { rooms: {} } as never);
      store.setChatDbKit(kit);
      return {
        onFirstSyncProgress: (progress) => {
          store.setFirstSyncProgress(progress);
          if (progress.phase === "waiting" && quick) service.showNewestChats();
        },
        onNewestChats: (ids) => store.addNewestChats(ids),
        onSync: (state, info) => {
          kit.syncEngine.noteSyncState(state, info?.fromCache);
          if (state === "PREPARED" || state === "SYNCING") store.refreshRooms(state);
        },
        onTimelineReset: (roomId, token) => store.handleTimelineReset(roomId, token),
        onTimeline: (event, room) => {
          const roomId = typeof room === "string" ? room : (room as { roomId: string }).roomId;
          store.markRoomChanged(roomId);
          if (store.roomsInitialized) void store.handleTimelineEvent(event, roomId);
        },
        onOwnEcho: (event, roomId) => { void store.handleOwnEcho(event, roomId); },
        onReceipt: (event, room) => store.handleReceiptEvent(event, room),
      };
    });
  };
  /** Android ends the app; what is stored stays, unless the account is removed. */
  const end = async ({ isRemoved = false } = {}) => {
    store.cleanup();
    if (isRemoved) await deleteChatDb();
    else closeChatDb();
    app.service.destroy();
    await settle();
  };

  const send = async (roomId: string, content: string) => {
    const local = await kit.messages.createLocal({ roomId, senderId: MY_ADDRESS, content });
    await kit.syncEngine.enqueue("send_message", roomId, { content }, local.clientId, 5);
    return local;
  };
  const inList = (roomId: string) => {
    const message = store.sortedRooms.find((room) => room.id === roomId)?.lastMessage;
    return message && `${message.content} (${message.status})`;
  };
  const inChat = () => store.activeMessages.filter((message) => message.senderId === MY_ADDRESS)
    .map((message) => `${message.content} (${message.status})`);
  /** What is stored of each chat, as the list shows it. */
  const stored = async () => Object.fromEntries((await kit.db.rooms.toArray()).map((room) => [room.id, {
    name: room.name, membership: room.membership, unread: room.unreadCount, members: room.members.length,
    last: [room.lastMessagePreview, room.lastMessageEventId, room.lastMessageTimestamp, room.lastMessageRowTs,
      room.lastMessageLocalStatus, room.lastMessageSenderId],
  }]));

  beforeEach(() => {
    freshPhone();
    useVirtualClock();
    muteConsole();
  });
  afterEach(async () => {
    await end({ isRemoved: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is what it would be without them", async () => {
    const pictures = [];
    for (const quick of [true, false]) {
      vi.setSystemTime(new Date("2026-12-31T08:00:00Z"));
      const server = new QuickServer();
      await open(server, { quick });
      await advance(10_000);
      expect(store.sortedRooms).toHaveLength(quick ? 30 : 0);
      expect(store.firstSyncProgress).not.toBeNull();
      if (quick) expect([store.sortedRooms[0].name, store.sortedRooms[0].unreadCount]).toEqual(["Chat 39", 2]);
      server.say(30, "first");
      await advance(1_000);
      server.say(3, "from further down");
      await advance(1_000);
      server.say(30, "second");
      await advance(1_000);
      server.chat(39).readUpTo = server.say(39, "read on another device");
      await advance(5_000);
      if (quick) expect(store.sortedRooms.slice(0, 3).map(({ name }) => name)).toEqual(["Chat 39", "Chat 30", "Chat 3"]);
      await untilLoaded(app);
      await advance(10_000);
      expect(store.firstSyncProgress).toBeNull();
      expect(store.sortedRooms).toHaveLength(CHATS);
      pictures.push({ list: store.sortedRooms.map(({ name, unreadCount }) => `${name} ${unreadCount}`), stored: await stored() });
      const ids = (await kit.db.messages.toArray()).map((row) => row.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      await end({ isRemoved: true });
      freshPhone();
    }
    expect(pictures[0]).toEqual(pictures[1]);
  });

  describe("a message I write meanwhile", () => {
    /** What the chat and the list say of it, every 200 ms. */
    const watch = async (until: () => boolean) => {
      const seen = { chat: [] as string[], list: [] as string[] };
      for (let left = 30_000; left > 0; left -= until() ? 200 : 0) {
        await advance(200, 200);
        const now = { chat: inChat().join(), list: inList(GROUP)! };
        for (const place of ["chat", "list"] as const) {
          if (now[place].includes("hello") && seen[place][seen[place].length - 1] !== now[place]) seen[place].push(now[place]);
        }
      }
      return seen;
    };
    const ONE_STATUS_AFTER_THE_OTHER = { chat: ["hello (sending)", "hello (sent)"], list: ["hello (sending)", "hello (sent)"] };
    const expectStoredOnce = async (server: QuickServer, { clientId, timestamp }: LocalMessage, before: number) => {
      expect(server.chat(38).events).toHaveLength(before + 1);
      const [event] = server.chat(38).events.slice(before);
      expect(await kit.rooms.getRoom(GROUP)).toMatchObject({
        lastMessageClientId: clientId, lastMessageRowTs: timestamp, lastMessageEventId: event.event_id,
        lastMessageTimestamp: event.origin_server_ts, lastMessageLocalStatus: "synced", unreadCount: 0,
      });
      expect(store.activeMessages.filter(({ content }) => content === "hello")).toHaveLength(1);
    };

    it.each<[string, number, Partial<QuickServer>]>([
      ["confirmed at once", 8_000, {}],
      ["that comes back before it is confirmed", 23_000, { sendMs: 12_000 }],
      ["confirmed after the switch", 23_000, { storeMs: 12_000 }],
    ])("has the same status in both places: %s", async (_when, atMs, times) => {
      const server = Object.assign(new QuickServer(30_000), times);
      await open(server);
      await advance(atMs);
      store.setActiveRoom(GROUP);
      await advance(2_000);
      const before = server.chat(38).events.length;
      const local = await send(GROUP, "hello");
      expect(await watch(() => app.loadedAtS() !== null)).toEqual(ONE_STATUS_AFTER_THE_OTHER);
      await expectStoredOnce(server, local, before);
      expect(store.sortedRooms[0].id).toBe(GROUP);
    });

    it.each<[string, Partial<QuickServer>]>([
      ["before the server has it", { isAway: true }],
      ["before its answer", { sendMs: 60_000 }],
    ])("is sent once when Android ends the app %s", async (_when, trouble) => {
      const server = Object.assign(new QuickServer(), trouble);
      const before = server.chat(38).events.length;
      await open(server);
      // The newest chats came while there still was a network.
      server.isAway = false;
      await advance(8_000);
      Object.assign(server, trouble);
      const local = await send(GROUP, "hello");
      await advance(500, 100);
      expect(inList(GROUP)).toBe("hello (sending)");
      await end();

      Object.assign(server, { isAway: false, sendMs: 0 });
      const other = server.say(39, "missed");
      await open(server);
      store.setActiveRoom(GROUP);
      await advance(1_000);
      // The list of the time before, at once.
      expect(store.sortedRooms).toHaveLength(30);
      const seen = await watch(() => app.loadedAtS() !== null);
      expect([seen.chat.at(-1), seen.list.at(-1)]).toEqual(["hello (sent)", "hello (sent)"]);
      expect(seen.chat.length).toBeLessThan(3);
      expect(seen.list.length).toBeLessThan(3);
      await expectStoredOnce(server, local, before);
      expect(store.sortedRooms).toHaveLength(CHATS);
      expect((await kit.messages.getByEventId(other))?.content).toBe("missed");
      expect(store.sortedRooms.find(({ name }) => name === "Chat 39")?.unreadCount).toBe(3);
    });
  });

  it("an entry that an older build left with a clock loses it at the start, and does not get it back", async () => {
    const server = new QuickServer(1_000);
    await open(server);
    await untilLoaded(app);
    const local = await send(GROUP, "hello");
    await advance(5_000);
    expect(inList(GROUP)).toBe("hello (sent)");
    await kit.rooms.updateRoom(GROUP, {
      lastMessageLocalStatus: "pending", lastMessageEventId: "$r38-1", lastMessageClientId: undefined, lastMessageRowTs: undefined,
    });
    await end();

    // The phone has lost the SDK's copy of the account: it is loaded anew.
    freshPhone();
    server.o.buildMs = BUILD_MS;
    server.forget();
    await advance(200_000, 100_000);
    await open(server);
    const seen: string[] = [];
    for (let t = 0; app.loadedAtS() === null || t < 150_000; t += 200) {
      await advance(200, 200);
      const now = inList(GROUP)!;
      if (now !== seen[seen.length - 1]) seen.push(now);
    }
    expect(app.loadedAtS()).toBeGreaterThan(300);
    expect(seen).toEqual(["hello (sending)", "hello (sent)"]);
    expect(await kit.rooms.getRoom(GROUP)).toMatchObject({ lastMessageClientId: local.clientId, lastMessageRowTs: local.timestamp });
  });
});
