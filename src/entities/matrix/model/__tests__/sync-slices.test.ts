import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as sdk from "matrix-js-sdk-bastyon/lib/browser-index.js";
import type { ISyncResponse } from "matrix-js-sdk-bastyon/lib/sync-accumulator";
import { afterOpenChat, openChatFirst } from "@/shared/lib/open-chat-first";
import { ROOMS_PER_SLICE, sliceLargeSyncs, sliceSyncResponse } from "../sync-slices";

const ME = "@me:hs.test";
const PEER = "@peer:hs.test";
const JOINED = 60;
const INVITED = 25;

const member = (id: string, who: string, membership: string, ts: number) => ({
  type: "m.room.member", state_key: who, sender: PEER, event_id: `$${id}-${who}`, origin_server_ts: ts, content: { membership },
});

/** Joined chats r0 (oldest) … r59 (newest), older invitations i0 … i24. */
function account(): ISyncResponse {
  const join: Record<string, unknown> = {};
  const invite: Record<string, unknown> = {};
  for (let i = 0; i < JOINED; i++) {
    const ts = 100_000 + i;
    join[`!r${i}:hs.test`] = {
      state: { events: [
        { type: "m.room.create", state_key: "", sender: ME, event_id: `$c${i}`, origin_server_ts: 1, content: {} },
        { type: "m.room.name", state_key: "", sender: ME, event_id: `$n${i}`, origin_server_ts: 1, content: { name: `Chat ${i}` } },
        member(`j${i}`, ME, "join", 1), member(`j${i}`, PEER, "join", 1),
      ] },
      timeline: { events: [0, 1].map((k) => ({
        type: "m.room.message", sender: PEER, event_id: `$t${i}-${k}`, origin_server_ts: ts + k * 0.5, content: { msgtype: "m.text", body: "hi" },
      })), limited: true, prev_batch: `p${i}` },
      ephemeral: { events: [] }, account_data: { events: [] },
      unread_notifications: { notification_count: i % 3, highlight_count: 0 },
      summary: { "m.joined_member_count": 2 },
    };
  }
  for (let i = 0; i < INVITED; i++) {
    invite[`!i${i}:hs.test`] = { invite_state: { events: [member(`v${i}`, ME, "invite", 50_000 + i)] } };
  }
  return {
    next_batch: "s1",
    account_data: { events: [{ type: "m.tag_order", content: { v: 1 } }] },
    device_one_time_keys_count: { signed_curve25519: 7 },
    rooms: { join, invite, leave: {}, knock: {} },
  } as unknown as ISyncResponse;
}

const idsOf = (part: ISyncResponse) => Object.values(part.rooms).flatMap((map) => Object.keys(map));

describe("sliceSyncResponse", () => {
  it("leaves a small answer alone", () => {
    const data = { next_batch: "s", account_data: { events: [] }, rooms: { join: { "!a:s": {} } } } as unknown as ISyncResponse;
    expect(sliceSyncResponse(data)).toEqual([data]);
    expect(sliceSyncResponse(data)[0]).toBe(data);
    const noRooms = { next_batch: "s" } as ISyncResponse;
    expect(sliceSyncResponse(noRooms)[0]).toBe(noRooms);
  });

  it("hands out every chat once, the newest first, and the account's own data once", () => {
    const data = account();
    const slices = sliceSyncResponse(data);
    const ids = slices.flatMap(idsOf);
    expect(ids).toHaveLength(JOINED + INVITED);
    expect(new Set(ids).size).toBe(JOINED + INVITED);
    expect(ids.slice(0, 3)).toEqual(["!r59:hs.test", "!r58:hs.test", "!r57:hs.test"]);
    expect(ids[ids.length - 1]).toBe("!i0:hs.test");
    expect(slices.every((s) => idsOf(s).length <= ROOMS_PER_SLICE)).toBe(true);
    expect(slices[0].rooms.join["!r59:hs.test"]).toBe(data.rooms.join["!r59:hs.test"]);
    expect(slices.filter((s) => s.account_data)).toEqual([slices[0]]);
    expect(slices.filter((s) => s.device_one_time_keys_count)).toEqual([slices[slices.length - 1]]);
  });
});

describe("sliceLargeSyncs with the real SDK", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const clients: sdk.MatrixClient[] = [];

  beforeEach(() => {
    for (const method of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    // Every look at the clock finds the turn used up: a pause before each slice.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 10));
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.stopClient();
    vi.restoreAllMocks();
  });

  /** A client whose store has the account saved; /sync itself never answers. */
  function savedAccount(opts: { sliced: boolean; onWholeAccount?: (loading: boolean) => void }) {
    const data = account();
    const store = new sdk.MemoryStore({ localStorage: undefined });
    store.getSavedSync = async () => ({ nextBatch: "s1", roomsData: data.rooms, accountData: data.account_data.events }) as never;
    store.getSavedSyncToken = async () => "s1";
    const client = sdk.createClient({
      baseUrl: "https://hs.test", userId: ME, accessToken: "t", deviceId: "D", store,
      fetchFn: async (resource) => {
        const { pathname } = new URL(String(resource));
        if (pathname.endsWith("/sync")) return new Promise<Response>(() => {});
        if (pathname.endsWith("/filter")) return json({ filter_id: "f1" });
        if (pathname.endsWith("/versions")) return json({ versions: ["v1.1", "r0.6.1"] });
        return json(pathname.includes("/pushrules") ? { global: {} } : {});
      },
    });
    clients.push(client);
    if (opts.sliced) sliceLargeSyncs(client, opts.onWholeAccount ?? (() => {}));
    const prepared = new Promise<void>((resolve) =>
      client.on("sync" as never, ((state: string) => { if (state === "PREPARED") resolve(); }) as never));
    return { client, prepared };
  }

  const picture = (client: sdk.MatrixClient) => client.getRooms()
    .map((room) => ({
      id: room.roomId, name: room.name, me: room.getMyMembership(), unread: room.getUnreadNotificationCount(),
      members: room.getJoinedMemberCount(), events: room.getLiveTimeline().getEvents().map((e) => e.getId()),
      back: room.getLiveTimeline().getPaginationToken("b" as never),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  it("ends with the same chats as the SDK alone", async () => {
    const [plain, sliced] = [savedAccount({ sliced: false }), savedAccount({ sliced: true })];
    await Promise.all([plain, sliced].map(({ client }) => client.startClient({ initialSyncLimit: 4 })));
    await Promise.all([plain.prepared, sliced.prepared]);
    expect(sliced.client.getRooms()).toHaveLength(JOINED + INVITED);
    expect(picture(sliced.client)).toEqual(picture(plain.client));
    expect(sliced.client.getAccountData("m.tag_order" as never)?.getContent()).toEqual({ v: 1 });
  });

  it("lets others work in between, and says so until the list is complete", async () => {
    const seen: number[] = [];
    const loading: boolean[] = [];
    const { client, prepared } = savedAccount({ sliced: true, onWholeAccount: (v) => loading.push(v) });
    client.on("sync" as never, ((state: string) => { if (state === "PREPARED") expect(loading).toEqual([true, false]); }) as never);
    let done = false;
    const others = new MessageChannel();
    others.port1.onmessage = () => {
      if (loading.length === 1) seen.push(client.getRooms().length);
      if (!done) others.port2.postMessage(null);
    };
    others.port2.postMessage(null);
    await client.startClient({ initialSyncLimit: 4 });
    await prepared;
    done = true;
    others.port1.close();
    // Somebody else had a turn while the list was half full, chats first that are new.
    expect(seen.some((n) => n > 0 && n < JOINED + INVITED)).toBe(true);
    expect(client.getRooms()[0].roomId).toBe("!r59:hs.test");
    expect(loading).toEqual([true, false]);
  });

  it("goes on with the saved account once an opened chat has what it needs", async () => {
    let finish!: () => void;
    openChatFirst(new Promise<void>((resolve) => { finish = resolve; }));
    const { client, prepared } = savedAccount({ sliced: true });
    await client.startClient({ initialSyncLimit: 4 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.getRooms()).toHaveLength(0);
    finish();
    await prepared;
    expect(client.getRooms()).toHaveLength(JOINED + INVITED);
  });

  it("does not hold back what comes after hours offline: it may be for the opened chat", async () => {
    let finish!: () => void;
    let isOpening = true;
    openChatFirst(new Promise<void>((resolve) => { finish = resolve; }));
    void afterOpenChat().then(() => { isOpening = false; });
    const handled: string[] = [];
    const api = { processSyncResponse: async (_state: unknown, part: ISyncResponse) => { handled.push(...idsOf(part)); } };
    const client = {} as { syncApi: typeof api };
    sliceLargeSyncs(client as unknown as sdk.MatrixClient, () => {});
    client.syncApi = api;
    await api.processSyncResponse({ oldSyncToken: "s0", nextSyncToken: "s1" }, account());
    expect(handled).toHaveLength(JOINED + INVITED);
    expect(isOpening).toBe(true);
    finish();
  });

  it("stops when the client is stopped, without calling the list complete first", async () => {
    const loading: boolean[] = [];
    const { client } = savedAccount({
      sliced: true,
      onWholeAccount: (v) => {
        loading.push(v);
        if (v) setTimeout(() => client.stopClient(), 0);
      },
    });
    await client.startClient({ initialSyncLimit: 4 });
    await vi.waitFor(() => expect(loading).toEqual([true, false]));
    expect(client.getRooms().length).toBeLessThan(JOINED + INVITED);
  });
});

describe("chats that do not come with /sync", () => {
  type Api = { processSyncResponse(state: object, data: ISyncResponse): Promise<void>; catchingUp?: boolean };
  const answer = (...ids: string[]) =>
    ({ next_batch: "s1", to_device: { events: [{}] }, rooms: { join: Object.fromEntries(ids.map((id) => [id, {}])) } }) as unknown as ISyncResponse;

  it("are given between two parts of an answer, and change nothing of what the SDK knows of /sync", async () => {
    const given: string[][] = [];
    let isBusy = false;
    const api: Api = {
      async processSyncResponse(_state, data) {
        expect(isBusy).toBe(false);
        isBusy = true;
        await new Promise((resolve) => { setTimeout(resolve, 1); });
        given.push(idsOf(data));
        // As the SDK does: an answer with to-device messages is not the last one.
        api.catchingUp = !!data.to_device;
        isBusy = false;
      },
    };
    const client = {} as sdk.MatrixClient;
    const asked: string[][] = [];
    const between = sliceLargeSyncs(client, () => {}, (part) => {
      // Decided when the part before it is done.
      asked.push([...given.flat()]);
      return part;
    });
    await between(async () => { throw new Error("no client has been started"); });
    (client as unknown as { syncApi: Api }).syncApi = api;

    const ids = Array.from({ length: ROOMS_PER_SLICE + 1 }, (_, i) => `!r${i}:hs`);
    const whole = api.processSyncResponse({ nextSyncToken: "s1" }, answer(...ids));
    const failing = between(async () => { throw new Error("gone"); });
    const quick = between((process) => process({}, { rooms: { join: { "!quick:hs": {} } } } as unknown as ISyncResponse));
    await expect(failing).rejects.toThrow("gone");
    await Promise.all([whole, quick]);
    expect(given).toEqual([ids.slice(0, ROOMS_PER_SLICE), ["!quick:hs"], ids.slice(ROOMS_PER_SLICE)]);
    expect(asked).toEqual([[], [...ids.slice(0, ROOMS_PER_SLICE), "!quick:hs"]]);
    await between((process) => process({}, { rooms: {} } as unknown as ISyncResponse));
    expect(given).toHaveLength(4);
    expect(api.catchingUp).toBe(true);
  });
});
