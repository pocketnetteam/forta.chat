import { useChatStore } from "@/entities/chat";
import { findPersonalRoom } from "@/entities/chat/lib/personal-room";

export function usePostBoost() {
  const chatStore = useChatStore();
  const showDonateModal = ref(false);
  const boostAddress = ref("");
  /** The author's chat, not the one the post was seen in: the money and the note
   *  are for the author. Null when the user has no chat with them. */
  const boostRoomId = ref<string | null>(null);

  const openBoost = (authorAddress: string) => {
    boostAddress.value = authorAddress;
    boostRoomId.value = findPersonalRoom(chatStore.sortedRooms, authorAddress)?.id ?? null;
    showDonateModal.value = true;
  };

  const closeBoost = () => {
    showDonateModal.value = false;
    boostAddress.value = "";
    boostRoomId.value = null;
  };

  return { showDonateModal, boostAddress, boostRoomId, openBoost, closeBoost };
}
