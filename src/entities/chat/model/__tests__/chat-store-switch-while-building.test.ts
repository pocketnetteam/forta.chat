// @vitest-environment happy-dom
/** Account switch while the chat list of a big account is still being built. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { hexEncode } from "@/shared/lib/matrix/functions";

const ME = `@${hexEncode("Meaddr")}:s`;
const makeRooms = (account: string, count: number) => Array.from({ length: count }, (_, i) => ({
  roomId: `!${account}-${i}:s`,
  name: `${account} chat ${i}`,
  selfMembership: "join",
  currentState: { getStateEvents: () => [] },
  getLiveTimeline: () => ({ getEvents: () => [] }),
  getUnreadNotificationCount: () => 0,
}));
let sdkRooms = makeRooms("none", 0);
const matrixKit = {
  client: { getUserId: () => ME },
  isTetatetChat: () => true,
  getRoomMembers: () => [{ userId: ME, membership: "join", rawDisplayName: "Me" }],
};
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    getUserId: () => ME,
    getRoom: (id: string) => sdkRooms.find((r) => r.roomId === id),
    getRooms: () => sdkRooms,
    isReady: () => true,
    getRoomAccountData: () => null,
    getIgnoredMatrixUserIds: () => [],
    matrixId: (id: string) => id,
    isMe: () => false,
    getSyncState: () => "SYNCING",
    client: { pushRules: undefined },
  }),
}));
/** Holds the build between two steps. */
let gate: Promise<void> | null = null;
vi.mock("@/shared/lib/yield-to-main", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/yield-to-main")>()),
  yieldToMain: () => gate ?? Promise.resolve(),
}));

import { closeChatDb, initChatDb } from "@/shared/lib/local-db";
import { useChatStore } from "../chat-store";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How many of these rooms belong to which account. */
const perAccount = (rooms: { id: string }[]) => rooms.reduce<Record<string, number>>((n, { id }) => {
  const account = id.slice(1).split("-")[0];
  return { ...n, [account]: (n[account] ?? 0) + 1 };
}, {});

describe("account switch while the list of a big account is being built", () => {
  let store: ReturnType<typeof useChatStore>;
  const open = async (account: string, rooms: number) => {
    sdkRooms = makeRooms(account, rooms);
    const kit = initChatDb(`${account}-account`, async () => undefined);
    store.setChatDbKit(kit as never);
    await wait(50);
    store.setHelpers(matrixKit as never, { rooms: {} } as never);
    return kit;
  };
  const firstSyncLands = () => {
    store.refreshRooms("PREPARED");
    store.refreshRooms("SYNCING");
  };

  beforeEach(() => {
    for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    setActivePinia(createTestingPinia({ stubActions: false }));
    store = useChatStore();
  });
  afterEach(async () => {
    gate = null;
    store.cleanup();
    closeChatDb();
    await wait(20);
    vi.restoreAllMocks();
  });

  it("shows and stores only the chats of the new account", async () => {
    await open("big", 120);
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    firstSyncLands();
    await wait(250);

    store.cleanup();
    closeChatDb();
    const { db } = await open("small", 3);
    release(); // the build of the big account goes on
    gate = null;
    await wait(300);
    expect(perAccount(store.sortedRooms)).toEqual({});

    firstSyncLands();
    await vi.waitFor(async () => {
      expect(perAccount(store.sortedRooms)).toEqual({ small: 3 });
      expect(perAccount(await db.rooms.toArray())).toEqual({ small: 3 });
    }, 3_000);
  });
});
