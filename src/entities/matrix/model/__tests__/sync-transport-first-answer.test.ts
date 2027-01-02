/** What happens to the first answer between the server and the SDK. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sdk from "matrix-js-sdk-bastyon/lib/browser-index.js";
import {
  advance, freshPhone, muteConsole, savedAnswerKeys, settle, textOf, toChunks, useVirtualClock,
} from "./first-sync-harness";
import { createFirstSyncStore, deleteFirstSyncAnswers, NOTHING_SAVED, type FirstSyncStore } from "../first-sync-store";
import {
  attachSyncTransport, FIRST_SYNC_ATTEMPTS, FORGET_FIRST_SYNC_AFTER_MS, SyncTransport, type FirstSyncProgress,
} from "../sync-transport";

const HS = "https://hs.test";
const FIRST = `${HS}/_matrix/client/v3/sync?filter=f1&timeout=0`;
const NEXT = `${FIRST}&since=s1`;
const KEY = "@504d65:hs|f1"; // "PMe"
const BODY = '{"next_batch":"s1"}';
const answer = (body = BODY, status = 200) => new Response(body, { status });
const server = () => vi.fn<typeof fetch>(async () => answer());
const phases: string[] = [];

/** A start of the app: a new page, the same databases. */
function openApp(base: typeof fetch, store = createFirstSyncStore(KEY), keepCopy?: () => boolean): SyncTransport {
  const transport = new SyncTransport((p: FirstSyncProgress) => { phases.push(p.phase); }, base);
  transport.useFirstSyncStore(store, keepCopy);
  return transport;
}
const get = async (transport: SyncTransport, url = FIRST) => (await transport.fetch(url, {})).text();
const fakeStore = (own: Partial<FirstSyncStore>): FirstSyncStore => ({
  load: async () => NOTHING_SAVED, save: async () => {}, setAttempts: async () => {}, clear: async () => {}, close() {}, ...own,
});

beforeEach(() => {
  freshPhone();
  muteConsole();
  phases.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the saved first answer", () => {
  it("is used when the app was closed while processing it: the server is not asked again", async () => {
    const base = server();
    expect(await get(openApp(base))).toBe(BODY);
    const next = openApp(base);
    expect(await get(next)).toBe(BODY);
    expect(next.replaying).toBe(true);
    expect(base).toHaveBeenCalledTimes(1);
    expect(phases).toEqual(["waiting", "downloading", "preparing", "preparing"]);
  });

  it.each([
    ["is kept until the SDK has surely stored the account, then deleted", false, []],
    ["stays when the SDK cannot store the account", true, [KEY]],
  ] as const)("%s", async (_, keepCopy, left) => {
    useVirtualClock();
    const transport = openApp(server(), undefined, () => keepCopy);
    const first = get(transport);
    await settle();
    await first;
    await get(transport, NEXT);
    await settle();
    expect(await savedAnswerKeysNow()).toEqual([KEY]);
    vi.setSystemTime(Date.now() + FORGET_FIRST_SYNC_AFTER_MS);
    await get(transport, NEXT);
    await settle();
    expect(await savedAnswerKeysNow()).toEqual(left);
  });

  it("an error is no answer", async () => {
    expect((await openApp(async () => answer("{}", 504)).fetch(FIRST, {})).status).toBe(504);
    expect(await savedAnswerKeys()).toEqual([]);
  });

  it("neither is the login page of a public Wi-Fi", async () => {
    const page = "<html>Sign in to the airport Wi-Fi</html>";
    const base = server().mockImplementationOnce(async () => answer(page));
    const transport = openApp(base);
    expect(await get(transport)).toBe(page);
    expect(await savedAnswerKeys()).toEqual([]);
    // The SDK cannot read it and asks again; by now the user has signed in there.
    expect(await get(transport)).toBe(BODY);
  });

  it.each([
    ["opening the database", { load: () => new Promise<never>(() => {}) }],
    ["writing the answer", { save: () => new Promise<never>(() => {}) }],
    ["writing the counter", { setAttempts: () => new Promise<never>(() => {}) }],
  ])("%s never ends: the first sync goes on without it", async (_, own) => {
    useVirtualClock();
    const base = server();
    const done = vi.fn();
    void get(openApp(base, fakeStore(own))).then(done);
    await advance(60_000, 10_000);
    expect(base).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(BODY);
  });

  it("is complete when writing it takes longer than the SDK waits for it", async () => {
    useVirtualClock();
    let opened!: () => void;
    const waiting = new Promise<void>((r) => { opened = r; });
    const real = createFirstSyncStore(KEY);
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      const request = {} as IDBOpenDBRequest;
      void waiting.then(() => {
        const late = open(name, version);
        late.onupgradeneeded = (e) => { Object.assign(request, { result: late.result }); request.onupgradeneeded?.(e); };
        late.onsuccess = (e) => { Object.assign(request, { result: late.result }); request.onsuccess?.(e); };
      });
      return request;
    });
    const transport = openApp(server(), { ...real, load: async () => NOTHING_SAVED, setAttempts: async () => {} });
    const handedOver = get(transport);
    await advance(30_000, 10_000);
    expect(await handedOver).toBe(BODY);
    opened();
    await settle();
    vi.mocked(indexedDB.open).mockRestore();
    const kept = createFirstSyncStore(KEY).load();
    await settle();
    expect(await textOf((await kept).chunks)).toBe(BODY);
  });
});

/** On the virtual clock fake-indexeddb still needs real turns. */
async function savedAnswerKeysNow(): Promise<string[]> {
  const keys = savedAnswerKeys();
  await settle();
  return (await keys).filter((k) => !k.startsWith("attempts:"));
}

describe("an answer the device does not get through", () => {
  /** The page dies while it processes the answer, every time. */
  const startsAndDies = async (base: typeof fetch, times: number) => {
    for (let i = 0; i < times; i++) await get(openApp(base));
  };

  it("is not tried for ever: the user decides, and it is not downloaded again for that", async () => {
    const base = server();
    await startsAndDies(base, FIRST_SYNC_ATTEMPTS);
    const transport = openApp(base);
    const done = vi.fn();
    const next = get(transport).then(done);
    await vi.waitFor(() => expect(phases.at(-1)).toBe("failed"));
    await settle();
    expect(done).not.toHaveBeenCalled();
    expect(transport.reasonToWait()).toMatch(/user/);

    transport.retryFirstSync();
    await next;
    expect(done).toHaveBeenCalledWith(BODY);
    expect(phases.at(-1)).toBe("preparing");
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("is downloaded anew the second time, in case the copy is what breaks it", async () => {
    const base = server();
    await startsAndDies(base, FIRST_SYNC_ATTEMPTS);
    for (let i = 0; i < FIRST_SYNC_ATTEMPTS; i++) {
      const transport = openApp(base);
      const next = get(transport);
      if (i === 0) await vi.waitFor(() => { expect(phases.at(-1)).toBe("failed"); transport.retryFirstSync(); });
      await next;
    }
    expect(base).toHaveBeenCalledTimes(1);

    const transport = openApp(base);
    const next = get(transport);
    await vi.waitFor(() => { expect(phases.at(-1)).toBe("failed"); transport.retryFirstSync(); });
    expect(await next).toBe(BODY);
    expect(base).toHaveBeenCalledTimes(2);
    expect((await createFirstSyncStore(KEY).load()).attempts).toBe(1);
  });

  it("counts in one page as well, and starts over once the SDK got through", async () => {
    const transport = openApp(server());
    for (let round = 0; round < 2; round++) {
      phases.length = 0;
      for (let i = 0; i < FIRST_SYNC_ATTEMPTS; i++) await get(transport);
      expect(phases).not.toContain("failed");
      const next = get(transport);
      await vi.waitFor(() => { expect(phases.at(-1)).toBe("failed"); transport.retryFirstSync(); });
      expect(await next).toBe(BODY);
      await get(transport, NEXT);
    }
  });

  it("sign-out ends the question", async () => {
    await startsAndDies(server(), FIRST_SYNC_ATTEMPTS);
    const stop = new AbortController();
    const transport = openApp(server());
    const result = transport.fetch(FIRST, { signal: stop.signal }).catch((e: Error) => e.name);
    await vi.waitFor(() => expect(phases.at(-1)).toBe("failed"));
    stop.abort();
    expect(await result).toBe("AbortError");
  });
});

describe("sign-out or account switch while the first answer is on its way to the SDK", () => {
  it("leaves no copy behind, at whatever moment it comes", async () => {
    for (let turns = 0; turns < 40; turns++) {
      const stop = new AbortController();
      const transport = openApp(server());
      const result = transport.fetch(FIRST, { signal: stop.signal }).catch(() => null);
      await settle(turns);
      stop.abort();
      transport.useFirstSyncStore(null);
      deleteFirstSyncAnswers("PMe");
      await result;
      await settle();
      expect(await savedAnswerKeys()).toEqual([]);
    }
  });

  const account = JSON.stringify({
    next_batch: "s1", rooms: { join: { "!r:hs": { state: { events: [] }, timeline: { events: [], prev_batch: "p" } } } },
  });
  it.each([
    ["written", (gate: Promise<void>) => fakeStore({ save: () => gate })],
    ["read", (gate: Promise<void>) => fakeStore({
      load: async () => { await gate; return { chunks: toChunks(account), savedAt: Date.now(), attempts: 0 }; },
    })],
  ])("the stopped client does not process the account when the copy is just being %s", async (_, store) => {
    let open!: () => void;
    const transport = openApp(async (resource, init) => {
      const url = new URL(String(resource));
      if (url.pathname.endsWith("/sync")) {
        if (!url.searchParams.has("since")) return answer(account);
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      if (url.pathname.endsWith("/filter")) return answer('{"filter_id":"f1"}');
      if (url.pathname.endsWith("/versions")) return answer('{"versions":["v1.1"]}');
      return answer(url.pathname.includes("/pushrules") ? '{"global":{}}' : "{}");
    }, store(new Promise<void>((r) => { open = r; })));
    const client = sdk.createClient({ baseUrl: HS, userId: "@me:hs", accessToken: "t", deviceId: "D", fetchFn: transport.fetch });
    attachSyncTransport(client.http, () => "f1");
    await client.startClient({ pollTimeout: 60_000, initialSyncLimit: 4 });
    await settle();
    client.stopClient();
    transport.useFirstSyncStore(null);
    open();
    await settle(60);
    expect(client.getRooms()).toHaveLength(0);
    expect(client.store.getSyncToken()).toBeNull();
  });
});
