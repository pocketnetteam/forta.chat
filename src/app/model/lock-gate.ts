/**
 * What stands before the app when a PIN is set. Without one it costs two reads
 * of localStorage and, next to the rest of the start, one look whether a PIN has
 * got lost there; none of the code behind the lock is loaded.
 */
import { AppLock } from "@/shared/lib/app-lock/lock-plugin";
import { whenChatsInteractive } from "@/shared/lib/boot-signals";
import { getElectronAPI, isAndroid } from "@/shared/lib/platform";
import { PLAIN_SESSIONS_KEY, VAULT_KEY, currentVault, isVaultOn, isVaultStored, vaultDisk } from "@/shared/lib/vault";
import { withTimeout } from "@/shared/lib/with-timeout";

/** The app itself needs the databases of the browser. If they do not answer, let it say so. */
const RECOVERY_TIMEOUT_MS = 10_000;
/** At the latest, when the chats do not come up. */
const TELL_AFTER_MS = 5_000;

let recovered: Promise<void> = Promise.resolve();

/** Resolves when localStorage is what it was when the app was last used. If that
 *  changes with what this page has started, it starts again. */
async function recover(): Promise<void> {
  const hadVault = isVaultStored();
  let isRefilled = false;
  try {
    isRefilled = await withTimeout(vaultDisk.recover(), RECOVERY_TIMEOUT_MS, "The copy of the vault");
  } catch (error) {
    console.warn("[BOOT] the copy of the vault was not read:", error instanceof Error ? error.name : "error");
  }
  if (!isRefilled && isVaultStored() === hadVault) return;
  location.reload();
  await new Promise(() => undefined);
}

/**
 * The system may still believe in a PIN, and cover a page that never locks. It has
 * time until the chats are there: a native call holds up others that the start is
 * waiting for. But where nobody is signed in, these can be new files that have
 * lost the vault, and the system has to put the old ones back.
 */
async function tellNoPin(): Promise<void> {
  const isSignedIn = localStorage.getItem(PLAIN_SESSIONS_KEY) !== null;
  await recovered;
  if (isSignedIn) await whenChatsInteractive(TELL_AFTER_MS);
  if (isVaultOn()) return;
  const state = { pin: false, locked: false };
  try {
    if (isAndroid) await AppLock.setState({ ...state, accounts: null });
    else await getElectronAPI()?.setLockState?.(state);
  } catch (error) {
    console.warn("[app-lock] the system does not know that there is no PIN:", error instanceof Error ? error.name : "error");
  }
}

/**
 * Resolves at once without a PIN, otherwise after the right one was entered.
 * `warmUp` is what the start can do meanwhile without reading anything of an
 * account.
 */
export async function passLock(warmUp: () => void): Promise<void> {
  recovered = recover();
  // Somebody without a PIN is not kept waiting here but in `noPinWasLost`.
  if (isVaultStored() || localStorage.length === 0) await recovered;
  if (!isVaultOn()) {
    window.addEventListener("storage", onStorageWithoutPin);
    void tellNoPin();
    return;
  }
  warmUp();
  const [{ startLocked }, { askPinAtStart }] = await Promise.all([
    import("@/features/app-lock"),
    import("@/app/ui/locked-start"),
  ]);
  await startLocked(askPinAtStart);
}

/** Before the app is shown to somebody without a PIN: there really was none. */
export const noPinWasLost = (): Promise<void> => recovered;

/** Another tab has set a PIN: this one still works with plain copies of what is
 *  in the vault now. Setting it here sends no such event to this page. */
function onStorageWithoutPin(event: StorageEvent): void {
  if (event.key === VAULT_KEY && event.newValue !== null && !currentVault()) location.reload();
}
