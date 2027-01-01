/**
 * A push can start the process without the page, and then Android decides alone
 * what is shown. This tells it which chats are hidden, and with a PIN also which
 * ones there are: under the PIN of a single account, a push for an unknown chat
 * is for an account that does not exist there, and nobody may notice it.
 */
import { watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { AppLock, type NativeRooms } from "@/shared/lib/app-lock/lock-plugin";
import { hiddenChatsRevision, hiddenListsOf } from "@/shared/lib/hidden-chats";
import { isVaultOn } from "@/shared/lib/vault";

/** The list changes in bursts while the app catches up. */
const SETTLE_MS = 1_000;

export function watchNativeChatRules(): () => void {
  const authStore = useAuthStore();
  const chatStore = useChatStore();
  /** What Android knows, by account; empty: it has to be told anew. */
  const told = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const failed = (error: unknown): void =>
    console.warn("[app-lock] chats not told to Android:", error instanceof Error ? error.name : "error");

  async function tell(rooms: NativeRooms): Promise<void> {
    const text = JSON.stringify(rooms);
    if (told.get(rooms.account) === text) return;
    told.set(rooms.account, text);
    try {
      await AppLock.setRooms(rooms);
      // Android has forgotten the names of hidden chats, and now takes those of unhidden ones.
      const { pushService } = await import("@/shared/lib/push");
      await pushService.syncRoomNamesToNative();
    } catch (error) {
      told.set(rooms.account, "");
      failed(error);
    }
  }

  /** While the first sync runs, the SDK and `rooms` have only the newest chats. The phone may have them all. */
  const allChats = (): string[] =>
    [...new Set([...chatStore.rooms.map((room) => room.id), ...chatStore.dexieRoomMap.keys()])].sort();

  function update(): void {
    timer = undefined;
    if (!chatStore.roomsInitialized) return;
    for (const { address } of authStore.sessions) {
      const { hidden, absent, notifications } = hiddenListsOf(address);
      const hasList = isVaultOn() && address === authStore.address;
      void tell({
        account: address,
        ...(hasList && { all: allChats() }),
        hidden: [...hidden].sort(),
        absent: [...absent].sort(),
        hiddenNotifications: notifications,
      });
    }
  }

  const stops = [
    watch(
      () => [authStore.address, chatStore.roomsInitialized, chatStore.rooms, chatStore.sortedRooms, hiddenChatsRevision.value],
      () => { timer ??= setTimeout(update, SETTLE_MS); },
      { immediate: true },
    ),
    watch(
      () => authStore.sessions.map((session) => session.address),
      (now, before) => {
        for (const account of before) {
          if (now.includes(account)) continue;
          told.delete(account);
          AppLock.forgetAccount({ account }).catch(failed);
        }
      },
    ),
  ];
  return () => {
    for (const stop of stops) stop();
    clearTimeout(timer);
  };
}
