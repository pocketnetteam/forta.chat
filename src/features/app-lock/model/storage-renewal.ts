/**
 * Removing a plain key from localStorage does not remove it from the disk. Its
 * files are only ever added to, and what was in them stays readable for months.
 * Only new files help. The apps for Android and for computers can have them:
 * nothing uses them before there is a page.
 *
 * 1. The page writes down what is in localStorage besides the vault, which is in
 *    the journal anyway ({@link VaultDisk.saveSnapshot}), and tells the system.
 * 2. At the next start of the app the old files are moved away. The page finds
 *    localStorage empty and fills it again ({@link VaultDisk.recover}).
 * 3. When a PIN has opened the vault from there, the old files are deleted. If
 *    the page never gets that far, they are put back.
 *
 * Steps 2 and 3 are StorageRenewal.kt and electron/storage-renewal.cjs.
 */
import { lockPlatform } from "@/shared/lib/app-lock/lock-platform";
import { vaultDisk } from "@/shared/lib/vault";

/** What changes after the last snapshot is lost with the old files: settings, never
 *  a key. Leaving the app takes one as well. */
const REFRESH_MS = 5 * 60_000;

let timer: ReturnType<typeof setInterval> | undefined;

function stop(): void {
  clearInterval(timer);
  timer = undefined;
  document.removeEventListener("visibilitychange", onHidden);
}

const onHidden = (): void => { if (document.hidden) void refresh(); };

async function refresh(): Promise<void> {
  if (!lockPlatform.renewStorage || !vaultDisk.isRenewalWanted) return stop();
  try {
    await vaultDisk.saveSnapshot();
    if (!(await lockPlatform.renewStorage())) stop();
  } catch (error) {
    // Tried again soon. Until then the old files stay.
    console.warn("[app-lock] the storage cannot be renewed yet:", error instanceof Error ? error.name : "error");
  }
}

/** Get rid of files that still show plain keys, if there are any. Never rejects. */
export async function renewStorage(): Promise<void> {
  if (!lockPlatform.renewStorage || !vaultDisk.isRenewalWanted) return;
  if (!timer) {
    timer = setInterval(() => void refresh(), REFRESH_MS);
    document.addEventListener("visibilitychange", onHidden);
  }
  await refresh();
}
