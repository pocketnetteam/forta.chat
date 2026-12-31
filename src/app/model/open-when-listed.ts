import { watch } from "vue";

/** What is needed of the chat store. */
interface ChatList {
  roomsInitialized: boolean;
  sortedRooms: Array<{ id: string }>;
}

/**
 * Opens a chat the app was started for (a tapped notification) as soon as it is
 * in the list. The list comes from the phone's database seconds before the first
 * sync is through, and a chat in it opens as after a tap on its row. One that is
 * not there yet waits for the first sync.
 */
export function openWhenListed(chats: ChatList, roomId: string, open: () => void): void {
  const canOpen = () => chats.roomsInitialized || chats.sortedRooms.some((room) => room.id === roomId);
  if (canOpen()) {
    open();
    return;
  }
  const stop = watch(canOpen, () => {
    stop();
    open();
  });
}
