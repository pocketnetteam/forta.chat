// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markRaw, nextTick, reactive } from "vue";

const h = vi.hoisted(() => ({
  setRooms: vi.fn(async (_rooms: { account: string }) => undefined),
  syncNames: vi.fn(async () => undefined),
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
vi.mock("@/shared/lib/push", () => ({ pushService: { syncRoomNamesToNative: h.syncNames } }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.chat }));

import { bindHiddenChats, changeHiddenFolder, hideChats, unhideChats } from "@/shared/lib/hidden-chats";
import { currentVault, setCurrentVault } from "@/shared/lib/vault";
import { ANNA, SEPARATE_PIN, WORK, closePage, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import { newVault } from "@/features/app-lock/model/app-lock";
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
const NOTHING_HIDDEN = { hidden: [], absent: [], hiddenNotifications: "hidden" };
/** What Android was told last about an account. */
const known = (account: string): unknown =>
  h.setRooms.mock.calls.map(([rooms]) => rooms).filter((rooms) => rooms.account === account).at(-1);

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
  bindHiddenChats(null);
  vi.useRealTimers();
});

describe("the chats Android has to know", () => {
  it("are told once they are loaded, and again only when they change", async () => {
    h.chat.roomsInitialized = false;
    await start();
    expect(h.setRooms).not.toHaveBeenCalled();

    h.chat.roomsInitialized = true;
    await settle();
    expect(known(ANNA.address)).toEqual({ account: ANNA.address, all: ["!a:s", "!b:s"], ...NOTHING_HIDDEN });
    // The chats of the other account are not at hand: what Android knows of them stays.
    expect(known(WORK.address)).toEqual({ account: WORK.address, ...NOTHING_HIDDEN });

    h.chat.rooms = [{ id: "!a:s" }, { id: "!b:s" }]; // a message has moved one up
    await settle();
    expect(h.setRooms).toHaveBeenCalledTimes(2);

    h.chat.rooms = [{ id: "!a:s" }, { id: "!b:s" }, { id: "!new:s" }];
    await settle();
    expect(h.setRooms).toHaveBeenCalledTimes(3);
    expect(known(ANNA.address)).toMatchObject({ all: ["!a:s", "!b:s", "!new:s"] });
  });

  it("are all that the phone has stored, while the first sync has brought only the newest", async () => {
    h.chat.dexieRoomMap.set("!a:s", {}).set("!old:s", {});
    await start();
    expect(known(ANNA.address)).toMatchObject({ all: ["!a:s", "!b:s", "!old:s"] });
  });

  it("are told again when the list on the phone has been read later", async () => {
    await start();
    h.chat.dexieRoomMap.set("!old:s", {});
    h.chat.sortedRooms = [{ id: "!old:s" }];
    await settle();
    expect(known(ANNA.address)).toMatchObject({ all: ["!a:s", "!b:s", "!old:s"] });
  });

  it("include the hidden ones of every open account, and what may be said about them", async () => {
    bindHiddenChats(WORK.address);
    hideChats(["!w:s"]);
    changeHiddenFolder({ notifications: "none" });
    bindHiddenChats(ANNA.address);
    await start();
    expect(known(ANNA.address)).toMatchObject({ hidden: [], hiddenNotifications: "hidden" });
    expect(known(WORK.address)).toMatchObject({ hidden: ["!w:s"], hiddenNotifications: "none" });

    hideChats(["!b:s", "!a:s"]);
    await settle();
    expect(known(ANNA.address)).toMatchObject({ hidden: ["!a:s", "!b:s"] });
    unhideChats(["!a:s", "!b:s"]);
    h.syncNames.mockClear();
    await settle();
    expect(known(ANNA.address)).toMatchObject({ hidden: [] });
    expect(h.syncNames).toHaveBeenCalled(); // Android has forgotten their names
  });

  it("are, under the separate PIN, those of its account, without the ones only the main PIN shows", async () => {
    vi.useRealTimers();
    await seedWithPin({ separate: true });
    bindHiddenChats(WORK.address);
    hideChats(["!main:s"]);
    await currentVault()?.flush();
    closePage();
    const vault = newVault();
    await vault.unlock(SEPARATE_PIN);
    setCurrentVault(vault);
    vi.useFakeTimers();
    bindHiddenChats(WORK.address);
    hideChats(["!own:s"]);
    Object.assign(h.auth, { address: WORK.address, sessions: [{ address: WORK.address }] });
    await start();
    expect(h.setRooms.mock.calls).toEqual([[
      { account: WORK.address, all: ["!a:s", "!b:s"], hidden: ["!own:s"], absent: ["!main:s"], hiddenNotifications: "hidden" },
    ]]);
  });

  it("are told again after a failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.setRooms.mockRejectedValueOnce(new Error("!a:s is wrong"));
    await start();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("!a:s");
    h.setRooms.mockClear();
    h.chat.rooms = [...h.chat.rooms];
    await settle();
    expect(h.setRooms.mock.calls).toEqual([[expect.objectContaining({ account: ANNA.address, all: ["!a:s", "!b:s"] })]]);
  });

  it("are, without a PIN, the hidden ones only", async () => {
    seedAccounts();
    bindHiddenChats(ANNA.address);
    hideChats(["!a:s"]);
    await start();
    expect(known(ANNA.address)).toEqual({ account: ANNA.address, ...NOTHING_HIDDEN, hidden: ["!a:s"] });
  });

  it("are forgotten with their account", async () => {
    await start();
    h.auth.sessions = [{ address: ANNA.address }];
    await settle();
    expect(h.forgetAccount.mock.calls).toEqual([[{ account: WORK.address }]]);
  });
});
