/**
 * Keeps the answer of the first /sync on disk until the SDK has saved it.
 *
 * On an account with thousands of chats the server needs minutes to build that
 * answer, and the SDK stores it only after processing all of it. If the app was
 * closed in between, everything started over. With the raw answer on disk the
 * next start continues from it; the following incremental /sync brings what
 * happened since.
 */
const DB_NAME = "forta-first-sync";
const STORE = "answers";
/** Older than this, asking the server again is better than a huge catch-up. */
export const FIRST_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
/** An answer the app never got through this many times may be what breaks it. */
export const FIRST_SYNC_MAX_USES = 2;

interface SavedAnswer {
  body: Blob | ArrayBuffer;
  savedAt: number;
  uses: number;
}

export interface FirstSyncStore {
  load(): Promise<Blob | null>;
  save(body: Blob): Promise<void>;
  clear(): Promise<void>;
}

const promisify = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function withStore<T>(run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  const db = await promisify(open);
  try {
    const tx = db.transaction(STORE, "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    done.catch(() => { /* reported by the await below or by run() */ });
    const result = await run(tx.objectStore(STORE));
    await done;
    return result;
  } finally {
    db.close();
  }
}

/** Best effort throughout: without the store the first /sync works as before. */
export function createFirstSyncStore(key: string, now: () => number = Date.now): FirstSyncStore {
  return {
    async load() {
      try {
        return await withStore(async (store) => {
          const saved = await promisify<SavedAnswer | undefined>(store.get(key));
          if (!saved) return null;
          if (now() - saved.savedAt > FIRST_SYNC_TTL_MS || saved.uses >= FIRST_SYNC_MAX_USES) {
            await promisify(store.delete(key));
            return null;
          }
          await promisify(store.put({ ...saved, uses: saved.uses + 1 }, key));
          return new Blob([saved.body]);
        });
      } catch (e) {
        console.warn("[sync] saved first /sync not readable:", e);
        return null;
      }
    },
    async save(body) {
      try {
        const buffer = await body.arrayBuffer();
        await withStore((store) => promisify(store.put({ body: buffer, savedAt: now(), uses: 0 }, key)));
      } catch (e) {
        console.warn("[sync] first /sync not saved:", e);
      }
    },
    async clear() {
      try {
        await withStore((store) => promisify(store.delete(key)));
      } catch { /* expires by itself */ }
    },
  };
}

/** Logout: no chat data of the account stays behind. */
export function deleteFirstSyncAnswers(): void {
  try { indexedDB.deleteDatabase(DB_NAME); } catch { /* ignore */ }
}
