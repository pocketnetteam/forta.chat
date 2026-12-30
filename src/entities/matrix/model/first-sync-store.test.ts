import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFirstSyncStore, deleteFirstSyncAnswers, FIRST_SYNC_MAX_USES, FIRST_SYNC_TTL_MS } from "./first-sync-store";
import { FORGET_FIRST_SYNC_AFTER_MS, SyncTransport } from "./sync-transport";

const FIRST = "https://hs.test/_matrix/client/v3/sync?filter=1&timeout=0";
const NEXT = `${FIRST}&since=s1`;
const answer = () => new Response(JSON.stringify({ next_batch: "s1" }), { status: 200 });
const text = async (blob: Blob | null) => blob && new TextDecoder().decode(await blob.arrayBuffer());

let n = 0;
let key = "";
beforeEach(() => { key = `user${n++}|1`; });

describe("createFirstSyncStore", () => {
  it("returns the answer after a restart, for the same account and filter only", async () => {
    await createFirstSyncStore(key).save(new Blob(["body"]));
    expect(await text(await createFirstSyncStore(key).load())).toBe("body");
    expect(await createFirstSyncStore("other|1").load()).toBeNull();
  });

  it("drops an answer that is too old", async () => {
    let now = 1_000;
    const store = createFirstSyncStore(key, () => now);
    await store.save(new Blob(["body"]));
    now += FIRST_SYNC_TTL_MS + 1;
    expect(await store.load()).toBeNull();
  });

  it("gives up on an answer the app never gets through", async () => {
    const store = createFirstSyncStore(key);
    await store.save(new Blob(["body"]));
    for (let i = 0; i < FIRST_SYNC_MAX_USES; i++) expect(await store.load()).not.toBeNull();
    expect(await store.load()).toBeNull();
  });

  it("leaves nothing after logout", async () => {
    await createFirstSyncStore(key).save(new Blob(["body"]));
    deleteFirstSyncAnswers();
    expect(await createFirstSyncStore(key).load()).toBeNull();
  });
});

describe("SyncTransport with a first sync store", () => {
  const start = (base: typeof fetch) => {
    const transport = new SyncTransport(undefined, base);
    transport.useFirstSyncStore(createFirstSyncStore(key));
    return transport;
  };

  it("does not ask the server again when the app was closed while processing", async () => {
    const base = vi.fn<typeof fetch>(async () => answer());
    expect(await (await start(base).fetch(FIRST, {})).json()).toEqual({ next_batch: "s1" });
    expect(await (await start(base).fetch(FIRST, {})).json()).toEqual({ next_batch: "s1" });
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("keeps the answer until the SDK has surely saved it, then forgets it", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      let now = 1_000_000;
      clock.mockImplementation(() => now);
      const transport = start(vi.fn<typeof fetch>(async () => answer()));
      await transport.fetch(FIRST, {});
      await transport.fetch(NEXT, {});
      expect(await createFirstSyncStore(key).load()).not.toBeNull();
      now += FORGET_FIRST_SYNC_AFTER_MS;
      await transport.fetch(NEXT, {});
      await vi.waitFor(async () => expect(await createFirstSyncStore(key).load()).toBeNull());
    } finally {
      clock.mockRestore();
    }
  });

  it("does not keep an error answer", async () => {
    const transport = start(vi.fn<typeof fetch>(async () => new Response("{}", { status: 504 })));
    expect((await transport.fetch(FIRST, {})).status).toBe(504);
    expect(await createFirstSyncStore(key).load()).toBeNull();
  });
});
