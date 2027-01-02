import { nextTick, reactive } from "vue";
import { describe, expect, it, vi } from "vitest";
import { openWhenListed } from "./open-when-listed";

const CHAT = { id: "!chat:s" };
const OTHER = { id: "!other:s" };

const start = (sortedRooms: Array<{ id: string }>, roomsInitialized = false) => {
  const chats = reactive({ sortedRooms, roomsInitialized });
  const open = vi.fn();
  openWhenListed(chats, CHAT.id, open);
  return { chats, open };
};

describe("a chat opened from a notification while the app starts", () => {
  it("opens at once when it is in the list, before the first sync", () => {
    expect(start([OTHER, CHAT]).open).toHaveBeenCalledTimes(1);
  });

  it("opens when the list from the phone's database has it, and only once", async () => {
    const { chats, open } = start([]);
    chats.sortedRooms = [OTHER];
    await nextTick();
    expect(open).not.toHaveBeenCalled();
    chats.sortedRooms = [OTHER, CHAT];
    await nextTick();
    expect(open).toHaveBeenCalledTimes(1);
    chats.roomsInitialized = true;
    chats.sortedRooms = [CHAT];
    await nextTick();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("waits for the first sync when the phone does not know the chat", async () => {
    const { chats, open } = start([OTHER]);
    chats.roomsInitialized = true;
    await nextTick();
    expect(open).toHaveBeenCalledTimes(1);
  });
});
