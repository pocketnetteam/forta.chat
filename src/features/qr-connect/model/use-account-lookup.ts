import { onScopeDispose, readonly, ref, watch } from "vue";
import { useUserStore, type UserLookup } from "@/entities/user";
import { useConnectivity } from "@/shared/lib/connectivity";
import { withTimeout } from "@/shared/lib/with-timeout";

const ASK_AGAIN_MS = 10_000;
const ANSWER_MS = 15_000;

/** Whether the address on the screen is somebody's account. Asked again for as
 *  long as the screen is open: the account may be a minute old, the network away. */
export function useAccountLookup(address: string) {
  const users = useUserStore();
  const { isOnline } = useConnectivity();
  const state = ref<UserLookup | "loading">("loading");
  const isSettled = () => state.value === "found" || state.value === "deleted";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isAsking = false;
  let isDisposed = false;

  const ask = async () => {
    if (isAsking || isDisposed) return;
    isAsking = true;
    clearTimeout(timer);
    const answer = await withTimeout(users.lookUpUser(address), ANSWER_MS, "profile lookup")
      .catch((): UserLookup => "unavailable");
    isAsking = false;
    if (isDisposed) return;
    state.value = answer;
    if (!isSettled()) timer = setTimeout(ask, ASK_AGAIN_MS);
  };

  void ask();
  watch(isOnline, (online) => {
    if (!online || isSettled()) return;
    state.value = "loading"; // what was said without a connection says nothing
    void ask();
  });
  onScopeDispose(() => {
    isDisposed = true;
    clearTimeout(timer);
  });
  return readonly(state);
}
