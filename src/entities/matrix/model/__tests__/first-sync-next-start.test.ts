// @vitest-environment happy-dom
/** What follows the first answer: the next request, and the next start of the app. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalIndexedDBStoreBackend } from "matrix-js-sdk-bastyon/lib/store/indexeddb-local-backend.js";
import { createFirstSyncStore } from "../first-sync-store";
import {
  advance, freshPhone, muteConsole, savedAnswerKeys, settle, SimServer, startApp, toChunks, untilLoaded,
  useVirtualClock, type App,
} from "./first-sync-harness";

const KEY = "@u:hs|f1";
const HOUR = 3_600_000;
let app: App | null = null;

const closeApp = async () => {
  app?.service.destroy();
  app = null;
  await settle();
};
/** The app was closed while the SDK processed this answer. */
const answerLeftBehind = async (body: string) => {
  const save = createFirstSyncStore(KEY).save(toChunks(body));
  await settle();
  await save;
};

const copies = async () => {
  const keys = savedAnswerKeys();
  await settle();
  return keys;
};

beforeEach(() => {
  freshPhone();
  useVirtualClock();
  muteConsole();
});
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the request after the first answer", () => {
  it("of a big account may take the server as long: it is not cut and asked for again", async () => {
    const server = new SimServer({ buildMs: 270_000, bodyMs: 60_000, catchUpMs: 100_000 });
    app = await startApp(server);
    await untilLoaded(app);
    await advance(150_000);
    expect(server.syncs.at(-1)?.since).not.toBe("s1");
    expect(server.syncs.filter((r) => r.since === "s1")).toHaveLength(1);
    expect(app.log.join()).not.toMatch(/RECONNECTING|ERROR/);
  });
});

describe("a saved first answer, used ten hours later", () => {
  const invite = (callId: string) => ({
    type: "m.call.invite", sender: "@a:hs", event_id: `$${callId}`, origin_server_ts: Date.now() - 5_000, unsigned: { age: 5_000 },
    content: { call_id: callId, version: 1, party_id: "X", lifetime: 60_000, offer: { type: "offer", sdp: "v=0" } },
  });
  const member = (user: string) => ({
    type: "m.room.member", state_key: user, sender: user, event_id: `$m${user}`, origin_server_ts: 2, content: { membership: "join" },
  });
  const room = (next: string, event: object) => JSON.stringify({ next_batch: next, rooms: { join: { "!r:hs": {
    state: { events: [
      { type: "m.room.create", state_key: "", sender: "@a:hs", event_id: "$c", origin_server_ts: 1, content: { creator: "@a:hs" } },
      member("@u:hs"), member("@a:hs"),
    ] },
    timeline: { events: [event], limited: false, prev_batch: "p" },
    ephemeral: { events: [] }, account_data: { events: [] }, unread_notifications: {},
  } } } });

  it("rings for the call that comes now, not for the one in the answer", async () => {
    vi.stubGlobal("RTCPeerConnection", class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
      createDataChannel() { return {}; }
      async setRemoteDescription() {}
      async getStats() { return new Map(); }
      getSenders() { return []; }
    });
    await answerLeftBehind(room("s1", invite("old")));
    await advance(10 * HOUR, HOUR);

    const server = new SimServer({ buildMs: 1_000, bodyMs: 100, catchUpMs: 5_000 });
    const real = server.fetch;
    Object.assign(server, { fetch: async (...[url, init]: Parameters<typeof fetch>) => {
      const answer = await real(url, init);
      return String(url).includes("since=s1") && !String(url).includes("since=s1%2B")
        ? new Response(room("s1+", invite("new")), { status: 200, headers: { "Content-Type": "application/json" } }) : answer;
    } });
    const ringing: string[] = [];
    app = await startApp(server, { onIncomingCall: (call) => { ringing.push((call as { callId: string }).callId); } });
    await advance(3_000);
    expect(app.loadedAtS()).not.toBeNull();
    expect(server.first).toHaveLength(0);
    expect(ringing).toEqual([]);
    await advance(5_000);
    expect(ringing).toEqual(["new"]);
  });
});

describe("while the SDK works through a whole account", () => {
  it("its list of chats counts as incomplete until the sync is reported", async () => {
    const rooms = 60;
    let whenPrepared: [boolean, number] | null = null;
    const first = await startApp(new SimServer({ buildMs: 5_000, bodyMs: 500, rooms }), {
      onSync: (state) => {
        if (state === "PREPARED") whenPrepared ??= [first.service.hasAllRooms(), first.service.getRooms().length];
      },
    });
    app = first;
    const whenCreated: boolean[] = [];
    (first.service.client as unknown as { on(event: string, cb: () => void): void })
      .on("Room", () => { whenCreated.push(first.service.hasAllRooms()); });
    expect(first.service.hasAllRooms()).toBe(true);
    await untilLoaded(first);
    expect(whenCreated).toEqual(Array(rooms).fill(false));
    expect(whenPrepared).toEqual([true, rooms]);
  });
});

describe("the next start of a big account", () => {
  const sdkStore = LocalIndexedDBStoreBackend.prototype as unknown as {
    init: () => Promise<void>;
    syncToDatabase: () => Promise<void>;
  };

  it("continues from the account the SDK stored, also when a slow phone needs 12 s to read it", async () => {
    app = await startApp(new SimServer({ buildMs: 2_000, bodyMs: 500 }));
    await advance(400_000, 5_000);
    await closeApp();
    expect(await copies()).toEqual([]); // it has to come from the SDK's store

    const init = sdkStore.init;
    vi.spyOn(sdkStore, "init").mockImplementation(async function (this: unknown) {
      await new Promise((r) => setTimeout(r, 12_000));
      return init.call(this as never);
    });
    const server = new SimServer({ buildMs: 270_000, bodyMs: 60_000 });
    app = await startApp(server);
    await advance(30_000);
    expect(server.syncs[0]?.since).toBeTruthy();
    expect(server.first).toHaveLength(0);
  });

  it("uses the raw answer when the SDK could not store the account (full disk)", async () => {
    const save = vi.spyOn(sdkStore, "syncToDatabase").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
    app = await startApp(new SimServer({ buildMs: 40_000, bodyMs: 5_000 }));
    await untilLoaded(app);
    await advance(300_000, 5_000);
    expect(save).toHaveBeenCalled();
    await closeApp();
    expect(await copies()).toEqual([KEY]);

    save.mockRestore();
    const server = new SimServer({ buildMs: 270_000, bodyMs: 60_000 });
    app = await startApp(server);
    expect(await untilLoaded(app, 20_000)).not.toBeNull();
    expect(server.first).toHaveLength(0);
  });
});
