// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestingPinia } from "@pinia/testing";
import { setActivePinia } from "pinia";
import {
  bindHiddenChats,
  hideChats,
  setHiddenFolderOpen,
  setHiddenFolderOpener,
  unhideChats,
} from "@/shared/lib/hidden-chats";
import type { ChatDbKit, LocalRoom } from "@/shared/lib/local-db";
import { makeMsg, makeRoom } from "@/test-utils";
import { ANNA, seedAccounts, seedUnderSeparatePin } from "@/test-utils/locked-app";
import { useChatStore } from "../chat-store";

let store: ReturnType<typeof useChatStore>;
const ids = (rooms: { id: string }[]): string[] => rooms.map((room) => room.id);
const CHATS = ["!a:s", "!b:s", "!c:s"];

beforeEach(() => {
  seedAccounts();
  bindHiddenChats(ANNA.address);
  setActivePinia(createTestingPinia({ stubActions: false }));
  store = useChatStore();
  store.rooms = CHATS.map((id, i) =>
    makeRoom({ id, unreadCount: 10 ** i, lastMessage: makeMsg({ roomId: id, timestamp: 100 - i }) }));
});
afterEach(() => {
  setHiddenFolderOpen(false);
  setHiddenFolderOpener(null);
  bindHiddenChats(null);
});

describe("hidden chats in the store", () => {
  it("have a list of their own and count nowhere else", () => {
    expect([ids(store.sortedRooms), ids(store.hiddenRooms), store.totalUnread]).toEqual([CHATS, [], 111]);
    hideChats(["!b:s"]);
    expect([ids(store.sortedRooms), ids(store.hiddenRooms), store.totalUnread]).toEqual([["!a:s", "!c:s"], ["!b:s"], 101]);
    unhideChats(["!b:s"]);
    expect([ids(store.sortedRooms), ids(store.hiddenRooms), store.totalUnread]).toEqual([CHATS, [], 111]);
  });

  it("nor when the list comes from the database, as it does in the app", async () => {
    const local = CHATS.map((id, i) => ({
      id, name: id, isGroup: true, members: [], membership: "join", isDeleted: false,
      unreadCount: 10 ** i, lastMessageTimestamp: 100 - i, updatedAt: 100 - i,
    }) as unknown as LocalRoom);
    store.setChatDbKit({
      rooms: { getAllRooms: async () => local, observeRoomChanges: () => () => undefined },
      eventWriter: { enableBatching: () => undefined },
    } as unknown as ChatDbKit);
    await vi.waitFor(() => expect(store.dexieRoomMap.size).toBe(3));
    expect([ids(store.sortedRooms), store.totalUnread]).toEqual([CHATS, 111]);
    hideChats(["!b:s"]);
    expect([ids(store.sortedRooms), ids(store.hiddenRooms), store.totalUnread]).toEqual([["!a:s", "!c:s"], ["!b:s"], 101]);
  });

  it("are not brought back by a new message", () => {
    hideChats(["!b:s"]);
    store.addMessage("!b:s", makeMsg({ roomId: "!b:s", timestamp: 10_000 }));
    expect([ids(store.sortedRooms), ids(store.hiddenRooms)]).toEqual([["!a:s", "!c:s"], ["!b:s"]]);
  });

  it("stay in the store: a message for them is not a message for an unknown chat", () => {
    hideChats(CHATS);
    expect(ids(store.rooms)).toEqual(CHATS);
    // Everything hidden is an empty list, not one that is still loading.
    expect([store.sortedRooms.length, store.isRoomListLoading, store.isRoomListAuthoritativeEmpty]).toEqual([0, false, false]);
  });

  it("open only with the folder, and take up where they were stopped", () => {
    const ask = vi.fn();
    setHiddenFolderOpener(ask);
    hideChats(["!b:s"]);
    store.setActiveRoom("!a:s");
    store.setActiveRoom("!b:s");
    expect([store.activeRoomId, ask.mock.calls.length]).toEqual(["!a:s", 1]);
    setHiddenFolderOpen(true);
    ask.mock.calls[0][0]();
    expect(store.activeRoomId).toBe("!b:s");
  });

  it("under a PIN for which they do not exist they are in no list, do not count and never open", async () => {
    await seedUnderSeparatePin(["!b:s"]);
    setHiddenFolderOpen(true);
    store.setActiveRoom("!b:s");
    expect([ids(store.sortedRooms), store.hiddenRooms, store.totalUnread, store.activeRoomId]).toEqual([
      ["!a:s", "!c:s"], [], 101, null,
    ]);
  });
});
