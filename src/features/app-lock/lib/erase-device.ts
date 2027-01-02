/**
 * The way out of a forgotten PIN: delete everything Forta keeps on this device.
 * On Android the system does it and closes the app. The desktop app starts again
 * and does it before there is a window. In a browser the page deletes what it can
 * reach and starts anew.
 */
import { PAYMENT_DB_NAME } from "@/shared/config";
import { lockPlatform } from "@/shared/lib/app-lock/lock-platform";
import { isNative } from "@/shared/lib/platform";
import { vaultDisk } from "@/shared/lib/vault";

/** For browsers that have no `indexedDB.databases()` to ask. */
const KNOWN_DATABASES = ["messages", "events", "files", PAYMENT_DB_NAME];
const DELETE_TIMEOUT_MS = 5000;

const deleteDatabase = (name: string): Promise<void> =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    // Blocked by another tab: the browser deletes it when that tab reloads.
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
    setTimeout(resolve, DELETE_TIMEOUT_MS);
  });

async function databaseNames(): Promise<string[]> {
  try {
    const listed = await indexedDB.databases();
    return listed.map((db) => db.name).filter((name): name is string => !!name);
  } catch {
    return KNOWN_DATABASES;
  }
}

async function deleteCachedFiles(): Promise<void> {
  if (!isNative) return;
  const { Filesystem, Directory } = await import("@capacitor/filesystem");
  const { files } = await Filesystem.readdir({ path: "", directory: Directory.Cache });
  for (const { name, type } of files) {
    const target = { path: name, directory: Directory.Cache };
    await (type === "directory" ? Filesystem.rmdir({ ...target, recursive: true }) : Filesystem.deleteFile(target))
      .catch(() => undefined);
  }
}

export async function eraseDevice(): Promise<void> {
  if (await lockPlatform.erase()) return; // the app is ending
  // The keys first: without them the rest is of little use to anybody. And first
  // the copy that a start would bring back.
  await vaultDisk.erase();
  localStorage.clear();
  sessionStorage.clear();
  await Promise.all((await databaseNames()).map(deleteDatabase));
  await deleteCachedFiles().catch(() => undefined);
  if (typeof caches !== "undefined") {
    await caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))).catch(() => undefined);
  }
  // What was still being written by the page is gone with it.
  localStorage.clear();
  location.reload();
}
