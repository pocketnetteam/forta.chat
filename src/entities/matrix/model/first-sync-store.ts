/**
 * Keeps the answer of the first /sync on disk until the SDK has saved it.
 *
 * On an account with thousands of chats the server needs minutes to build that
 * answer, and the SDK stores it only after processing all of it. If the app was
 * closed in between, everything started over. With the raw answer on disk the
 * next start continues from it; the following incremental /sync brings what
 * happened since.
 */
import { hexEncode } from "@/shared/lib/matrix/functions";

const DB_NAME = "forta-first-sync";
const STORE = "answers";
/** Older than this, asking the server again is better than a huge catch-up. */
export const FIRST_SYNC_TTL_MS = 24 * 60 * 60 * 1000;

/** The body as it arrived. Not a Blob: that is one more copy of the megabytes,
 *  and an old WebView cannot read one back. */
export type BodyChunks = Uint8Array<ArrayBuffer>[];

export interface SavedFirstSync {
  chunks: BodyChunks | null;
  savedAt: number;
  /** How often the SDK was given a first answer here and did not get through. */
  attempts: number;
}

export const NOTHING_SAVED: Readonly<SavedFirstSync> = { chunks: null, savedAt: 0, attempts: 0 };

export interface FirstSyncStore {
  load(): Promise<SavedFirstSync>;
  save(chunks: BodyChunks): Promise<void>;
  setAttempts(attempts: number): Promise<void>;
  clear(): Promise<void>;
  /** The account is gone: nothing is written from now on. */
  close(): void;
}

interface AnswerRecord { chunks: BodyChunks; savedAt: number }
interface AttemptsRecord { count: number; at: number }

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

/** A record of its own: counting must not rewrite the megabytes next to it,
 *  which a nearly full disk refuses. */
const attemptsKey = (key: string) => `attempts:${key}`;
const startingWith = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);
const deleteAll = async (store: IDBObjectStore, prefix: string) => {
  await promisify(store.delete(startingWith(prefix)));
  await promisify(store.delete(startingWith(attemptsKey(prefix))));
};

/** `key` is `<user id>|<filter id>`. Best effort throughout: without the store
 *  the first /sync works as before. */
export function createFirstSyncStore(key: string, now: () => number = Date.now): FirstSyncStore {
  const ofThisUser = key.slice(0, key.lastIndexOf("|") + 1);
  const recent = (at: number) => now() - at <= FIRST_SYNC_TTL_MS;
  let closed = false;
  const attempt = async (what: string, run: (store: IDBObjectStore) => Promise<unknown>) => {
    try {
      // Checked inside: whatever sign-out deletes afterwards waits for this one.
      await withStore(async (store) => { if (!closed) await run(store); });
    } catch (e) {
      console.warn(`[sync] saved first /sync: ${what} failed:`, e);
    }
  };
  return {
    async load() {
      try {
        return await withStore(async (store) => {
          const answer = await promisify<AnswerRecord | undefined>(store.get(key));
          const tried = await promisify<AttemptsRecord | undefined>(store.get(attemptsKey(key)));
          const attempts = tried && recent(tried.at) ? tried.count : 0;
          if (answer?.chunks && recent(answer.savedAt)) return { ...answer, attempts };
          // Too old, or the answer to a filter that is no longer used.
          await promisify(store.delete(startingWith(ofThisUser)));
          return { ...NOTHING_SAVED, attempts };
        });
      } catch (e) {
        console.warn("[sync] saved first /sync: reading failed:", e);
        return NOTHING_SAVED;
      }
    },
    save(chunks) {
      // Now, not once the database is open: the caller empties its list when
      // that takes too long. A view would be stored with the whole buffer it
      // looks at.
      const own = chunks.map((c) => (c.byteLength === c.buffer.byteLength ? c : c.slice()));
      return attempt("writing", async (store) => {
        await promisify(store.delete(startingWith(ofThisUser)));
        await promisify(store.put({ chunks: own, savedAt: now() } satisfies AnswerRecord, key));
      });
    },
    setAttempts: (count) => attempt("counting", async (store) => {
      if (count > 0) await promisify(store.put({ count, at: now() } satisfies AttemptsRecord, attemptsKey(key)));
      else await promisify(store.delete(attemptsKey(key)));
    }),
    clear: () => attempt("deleting", (store) => deleteAll(store, ofThisUser)),
    close() { closed = true; },
  };
}

/** Sign-out: no chat data of the account stays behind; other accounts keep theirs.
 *  By address, which is known even when the sign-in never got a user id.
 *  Without one, everything goes. */
export function deleteFirstSyncAnswers(address?: string | null): void {
  // Unreadable: then nothing of it is worth keeping.
  const deleteDb = () => { try { indexedDB.deleteDatabase(DB_NAME); } catch { /* ignore */ } };
  if (!address) deleteDb();
  else withStore((store) => deleteAll(store, `@${hexEncode(address).toLowerCase()}:`)).catch(deleteDb);
}
