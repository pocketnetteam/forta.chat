/** What can lock a running app or change the PIN under it: leaving the app,
 *  nobody at the computer, and the other tabs of the browser. */
import { watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useCallStore } from "@/entities/call";
import { useThemeStore } from "@/entities/theme";
import { isAppLocked } from "@/shared/lib/app-lock";
import { closeHiddenFolderAfter } from "@/shared/lib/hidden-chats";
import { currentVault, touchVault } from "@/shared/lib/vault";
import { VAULT_DATA_PREFIX, VAULT_KEY } from "@/shared/lib/vault/vault-keys";
import { LOCK_SIGNAL_KEY, isOwnAccountThere, lockNow, setRunning, tellPlatform } from "./app-lock";
import { startAutoLock } from "./auto-lock";

const isMediaPlaying = (): boolean =>
  [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((media) => !media.paused);

/** Keys go to the lock screen and to a call, not to what is hidden behind them. */
function keepKeysOut(event: KeyboardEvent): void {
  if (!isAppLocked()) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("[data-lock-layer]")) return;
  // Typed with nothing in focus: for the number pad, which listens on window.
  if (target === null || target === document.body || target === document.documentElement) {
    if (/^[0-9]$|^Backspace$/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) return;
  }
  if (event.key === "Tab") return;
  event.stopImmediatePropagation();
}

async function onStorage(event: StorageEvent): Promise<void> {
  if (event.storageArea !== localStorage) return;
  if (event.key === LOCK_SIGNAL_KEY) return lockNow({ tellOthers: false });
  const isAboutAccounts = event.key === VAULT_KEY;
  if (!isAboutAccounts && !event.key?.startsWith(VAULT_DATA_PREFIX)) return;
  const vault = currentVault();
  // Another tab changed a PIN: what this page holds may not open it any more.
  if (isAboutAccounts && !(await vault?.isUpToDate())) return location.reload();
  await vault?.refresh();
  if (isAboutAccounts) {
    if (!isOwnAccountThere()) return location.reload();
    useAuthStore().syncSessionsFromStorage();
  }
  touchVault(); // the hidden chats are among what is stored there
}

export function startLockWatch(): () => void {
  setRunning(true);
  void tellPlatform();
  const stopAutoLock = startAutoLock({
    lock: lockNow,
    isLocked: isAppLocked,
    onAbsence: closeHiddenFolderAfter,
    isBusy: () => useCallStore().hasLiveCall || isMediaPlaying(),
  });
  // The native cover has the colour of the page.
  const themeStore = useThemeStore();
  const stopTheme = watch(() => themeStore.isDarkMode, () => void tellPlatform());
  const storageListener = (event: StorageEvent): void => void onStorage(event);
  window.addEventListener("storage", storageListener);
  window.addEventListener("keydown", keepKeysOut, { capture: true });
  return () => {
    setRunning(false);
    stopAutoLock();
    stopTheme();
    window.removeEventListener("storage", storageListener);
    window.removeEventListener("keydown", keepKeysOut, { capture: true });
  };
}
