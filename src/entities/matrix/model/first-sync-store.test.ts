import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hexEncode } from "@/shared/lib/matrix/functions";
import { freshPhone, muteConsole, savedAnswerKeys, settle, textOf, toChunks } from "./__tests__/first-sync-harness";
import { createFirstSyncStore, deleteFirstSyncAnswers, FIRST_SYNC_TTL_MS } from "./first-sync-store";

const keyOf = (address: string, filter = "f1") => `@${hexEncode(address).toLowerCase()}:hs|${filter}`;
const KEY = keyOf("PMe");
const saved = async (key = KEY) => textOf((await createFirstSyncStore(key).load()).chunks);

beforeEach(() => {
  freshPhone();
  muteConsole();
});
afterEach(() => { vi.restoreAllMocks(); });

describe("createFirstSyncStore", () => {
  it("returns the answer and the attempts after a restart, for the same account and filter only", async () => {
    const before = createFirstSyncStore(KEY);
    await before.save(toChunks("bo", "dy"));
    await before.setAttempts(2);
    const after = await createFirstSyncStore(KEY).load();
    expect(await textOf(after.chunks)).toBe("body");
    expect(after.attempts).toBe(2);
    expect(await saved(keyOf("POther"))).toBeNull();
    expect(await saved()).toBe("body");
  });

  it("drops what is too old", async () => {
    let now = 1_000;
    const store = createFirstSyncStore(KEY, () => now);
    await store.save(toChunks("body"));
    await store.setAttempts(2);
    now += FIRST_SYNC_TTL_MS + 1;
    expect(await store.load()).toMatchObject({ chunks: null, attempts: 0 });
  });

  it("an update that changes the filter does not leave the old copy behind", async () => {
    await createFirstSyncStore(keyOf("PMe", "old")).save(toChunks("old"));
    await createFirstSyncStore(keyOf("PMe", "new")).load();
    expect(await savedAnswerKeys()).toEqual([]);
    await createFirstSyncStore(keyOf("PMe", "old")).save(toChunks("old"));
    await createFirstSyncStore(keyOf("PMe", "new")).save(toChunks("new"));
    expect(await savedAnswerKeys()).toEqual([keyOf("PMe", "new")]);
  });

  it("a full disk: what is there stays readable", async () => {
    const store = createFirstSyncStore(KEY);
    await store.save(toChunks("body"));
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    await store.setAttempts(1);
    expect(await saved()).toBe("body");
  });

  it("keeps what it was given, also when the caller drops it before the database is open", async () => {
    const chunks = toChunks("body");
    const writing = createFirstSyncStore(KEY).save(chunks);
    chunks.length = 0;
    await writing;
    expect(await saved()).toBe("body");
  });

  it("stores a piece without the rest of the buffer it is a part of", async () => {
    const [big] = toChunks("x".repeat(10_000));
    await createFirstSyncStore(KEY).save([big.subarray(0, 4)]);
    const [piece] = (await createFirstSyncStore(KEY).load()).chunks!;
    expect(piece.buffer.byteLength).toBe(4);
  });
});

describe("sign-out", () => {
  it("deletes the answer of that account only", async () => {
    for (const address of ["PBig", "PSmall"]) {
      const store = createFirstSyncStore(keyOf(address));
      await store.save(toChunks(address));
      await store.setAttempts(1);
    }
    deleteFirstSyncAnswers("PSmall");
    await settle();
    expect(await savedAnswerKeys()).toEqual([keyOf("PBig"), `attempts:${keyOf("PBig")}`]);
  });

  it("deletes everything when the address is not known", async () => {
    await createFirstSyncStore(KEY).save(toChunks("body"));
    deleteFirstSyncAnswers();
    await settle();
    expect(await savedAnswerKeys()).toEqual([]);
  });

  it("nothing is written afterwards, also by a write that was already on its way", async () => {
    const store = createFirstSyncStore(KEY);
    const writing = store.save(toChunks("body"));
    store.close();
    deleteFirstSyncAnswers("PMe");
    await writing;
    await store.setAttempts(1);
    await settle();
    expect(await savedAnswerKeys()).toEqual([]);
  });
});
