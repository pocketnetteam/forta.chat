import { computed, onScopeDispose, reactive, readonly, watch, type Ref } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import type { UserLookup } from "@/entities/user";
import { useContacts } from "@/features/contacts";
import { waitForDirectRooms } from "@/features/contacts/model/direct-room";
import { useConnectivity } from "@/shared/lib/connectivity";
import { isOutOfSight } from "@/shared/lib/hidden-chats";
import { hexEncode } from "@/shared/lib/matrix/functions";

/**
 * The private chat with somebody whose card is on the screen. One that is on the
 * list opens by itself. Anything the other person would notice — an invitation, or
 * an answer to theirs — waits for `ask`, and then for a connection.
 */
export function usePersonChat(
  address: string,
  account: Readonly<Ref<UserLookup | "loading">>,
  onOpen: (roomId: string) => void,
) {
  const auth = useAuthStore();
  const chatStore = useChatStore();
  const { isOnline } = useConnectivity();
  const { getOrCreateRoom } = useContacts();
  const matrix = getMatrixClientService();
  const theirId = matrix.matrixId(hexEncode(address).toLowerCase());

  const state = reactive({
    isBlocked: false,
    /** "Message" was tapped and the chat is not open yet. */
    isAsked: false,
    isUnblocking: false,
    hasFailed: false,
  });
  let isClosed = false;
  let isRunning = false;
  onScopeDispose(() => { isClosed = true; });

  const openExisting = async () => {
    state.isBlocked = matrix.isMatrixUserIgnored(theirId);
    if (state.isBlocked) return;
    const rooms = await waitForDirectRooms(address);
    // Not a hidden one: a card that asks for the PIN by itself tells about it.
    const room = rooms.find(({ roomId, mine, theirs }) => mine === "join" && theirs !== "leave"
      && !isOutOfSight(roomId) && chatStore.rooms.some(({ id }) => id === roomId));
    if (room && !isClosed) onOpen(room.roomId);
  };
  watch(() => auth.matrixReady, (ready) => {
    if (ready) openExisting().catch((e) => console.warn("[qr-connect] could not look for the chat:", e));
  }, { immediate: true });

  const canGo = computed(() => state.isAsked && !state.isBlocked && isOnline.value && auth.matrixReady
    && (account.value === "found" || account.value === "unavailable"));
  const go = async () => {
    if (isRunning) return;
    isRunning = true;
    // After a start this can take a while. Up to here nothing is sent.
    await waitForDirectRooms(address).catch(() => undefined);
    if (!isClosed && canGo.value) {
      const roomId = await getOrCreateRoom(address);
      state.isAsked = false;
      state.hasFailed = !roomId;
      if (roomId && !isClosed) onOpen(roomId);
    }
    isRunning = false;
  };
  watch(canGo, (can) => { if (can) void go(); });
  // There is nobody to write to. Should they sign up later, it takes another tap.
  watch(account, (answer) => {
    if (answer === "missing" || answer === "deleted") state.isAsked = false;
  });

  function ask(): void {
    state.hasFailed = false;
    state.isAsked = true;
  }

  async function unblock(): Promise<void> {
    state.isUnblocking = true;
    state.hasFailed = false;
    try {
      await matrix.unignoreMatrixUser(theirId);
      state.isBlocked = false;
    } catch (e) {
      console.warn("[qr-connect] not unblocked:", e);
      state.hasFailed = true;
    }
    state.isUnblocking = false;
  }

  return { state: readonly(state), ask, unblock };
}
