// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markRaw, nextTick, reactive } from "vue";

const h = vi.hoisted(() => ({
  setRooms: vi.fn(async (_rooms: unknown) => undefined),
  forgetAccount: vi.fn(async (_options: unknown) => undefined),
  auth: null as unknown as { address: string | null; sessions: { address: string }[] },
  chat: null as unknown as {
    roomsInitialized: boolean;
    rooms: { id: string }[];
    sortedRooms: { id: string }[];
    dexieRoomMap: Map<string, object>;
  },
}));
vi.mock("@/shared/lib/app-lock/lock-plugin", () => ({
  AppLock: { setRooms: h.setRooms, forgetAccount: h.forgetAccount },
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.chat }));

import { ANNA, WORK, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import { watchNativeChatRules } from "../native-chat-rules";

let stop: () => void;
const settle = async (): Promise<void> => {
  await nextTick();
  await vi.advanceTimersByTimeAsync(1_000);
};
const start = async (): Promise<void> => {
  stop = watchNativeChatRules();
  await settle();
};

beforeEach(async () => {
  vi.clearAllMocks();
  await seedWithPin();
  vi.useFakeTimers();
  h.auth = reactive({ address: ANNA.address, sessions: [{ address: ANNA.address }, { address: WORK.address }] });
  // As in the store: the map itself tells nobody that it has changed.
  const dexieRoomMap = markRaw(new Map<string, object>());
  h.chat = reactive({ roomsInitialized: true, rooms: [{ id: "!b:s" }, { id: "!a:s" }], sortedRooms: [], dexieRoomMap });
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the chats Android has to know", () => {
  it("are told once they are loaded, and again only when they change", async () => {
    h.chat.roomsInitialized = false;
    await start();
    expect(h.setRooms).not.toHaveBeenCalled();

    h.chat.roomsInitialized = true;
    await settle();
    expect(h.setRooms.mock.calls).toEqual([[{ account: ANNA.address, all: ["!a:s", "!b:s"] }]]);

    h.chat.rooms = [{ id: "!a:s" }, { id: "!b:s" }]; // a message has moved one up
    await settle();
    expect(h.setRooms).toHaveBeenCalledOnce();

    h.chat.rooms = [{ id: "!a:s" }, { id: "!b:s" }, { id: "!new:s" }];
    await settle();
    expect(h.setRooms).toHaveBeenLastCalledWith({ account: ANNA.address, all: ["!a:s", "!b:s", "!new:s"] });
  });

  it("are all that the phone has stored, while the first sync has brought only the newest", async () => {
    h.chat.dexieRoomMap.set("!a:s", {}).set("!old:s", {});
    await start();
    expect(h.setRooms).toHaveBeenLastCalledWith({ account: ANNA.address, all: ["!a:s", "!b:s", "!old:s"] });
  });

  it("are told again when the list on the phone has been read later", async () => {
    await start();
    h.chat.dexieRoomMap.set("!old:s", {});
    h.chat.sortedRooms = [{ id: "!old:s" }];
    await settle();
    expect(h.setRooms).toHaveBeenLastCalledWith({ account: ANNA.address, all: ["!a:s", "!b:s", "!old:s"] });
  });

  it("are told again after a failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.setRooms.mockRejectedValueOnce(new Error("!a:s is wrong"));
    await start();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("!a:s");
    h.chat.rooms = [...h.chat.rooms];
    await settle();
    expect(h.setRooms).toHaveBeenCalledTimes(2);
  });

  it("are nobody's business without a PIN", async () => {
    seedAccounts();
    await start();
    expect(h.setRooms).not.toHaveBeenCalled();
  });

  it("are forgotten with their account", async () => {
    await start();
    h.auth.sessions = [{ address: ANNA.address }];
    await settle();
    expect(h.forgetAccount.mock.calls).toEqual([[{ account: WORK.address }]]);
  });
});
