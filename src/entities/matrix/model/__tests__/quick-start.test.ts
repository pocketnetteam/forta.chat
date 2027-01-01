// @vitest-environment happy-dom
/**
 * The newest chats ahead of a first /sync that takes minutes: the real service
 * and SDK against a simulated Synapse that has sliding sync.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openChatFirst } from "@/shared/lib/open-chat-first";
import { START_AFTER_MS } from "../quick-start";
import type { ServerOptions } from "./first-sync-harness";
import { advance, freshPhone, muteConsole, startApp, untilLoaded, useVirtualClock, type App } from "./first-sync-harness";
import { BUILD_MS, CHATS, ME, PEER, QuickServer } from "./quick-start-server";

/** As far as the SDK needs it to let a call ring. */
class FakePeerConnection extends EventTarget {
  signalingState = "stable";
  async setRemoteDescription(): Promise<void> { /* nothing to connect */ }
  async addIceCandidate(): Promise<void> { /* nothing to connect */ }
  async getStats(): Promise<Map<string, unknown>> { return new Map(); }
  close(): void { this.signalingState = "closed"; }
}

/** Signs in, and asks for the newest chats like the app does while it waits. */
async function open(server: QuickServer, opts: { quick?: boolean } = {}) {
  const shown: string[] = [];
  const news: string[] = [];
  const resets: string[] = [];
  /** Messages of mine that the server has sent back. */
  const echoes: string[] = [];
  /** Chat and call, in the order in which they rang, and when. */
  const rings: string[] = [];
  const rangAtS: number[] = [];
  /** Unread messages of !r39 at the moment the account is there. */
  const unread: number[] = [];
  const app = await startApp(server, (service) => ({
    onFirstSyncProgress: ({ phase }) => { if (phase === "waiting" && opts.quick !== false) service.showNewestChats(); },
    onNewestChats: (ids) => shown.push(...ids),
    onTimeline: (event) => news.push((event as { getId(): string }).getId()),
    onTimelineReset: (roomId, token) => resets.push(`${roomId} ${token}`),
    onOwnEcho: (event) => echoes.push((event as { getId(): string }).getId()),
    onIncomingCall: (call) => {
      const { roomId, callId, getOpponentMember } = call as { roomId: string; callId: string; getOpponentMember(): { userId: string } };
      rings.push(`${roomId} ${callId} ${getOpponentMember.call(call).userId}`);
      rangAtS.push(server.nowS());
    },
    onSync: (state) => { if (state === "PREPARED") unread.push((service.getRoom("!r39:hs") as SdkRoom).getUnreadNotificationCount()); },
  }));
  return { app, shown, news, echoes, resets, unread, rings, rangAtS };
}

interface SdkRoom {
  roomId: string; name: string;
  getMyMembership(): string; getUnreadNotificationCount(): number; getJoinedMemberCount(): number;
  getLiveTimeline(): { getEvents(): { getId(): string }[]; getPaginationToken(dir: string): string | null };
  currentState: { events: Map<string, Map<string, { getId(): string }>> };
}
const roomOf = (app: App, n: number) => app.service.getRoom(`!r${n}:hs`) as SdkRoom | null;
const eventsOf = (app: App, n: number) => roomOf(app, n)!.getLiveTimeline().getEvents().map((e) => e.getId());
const membersOf = (app: App, n: number) => [...(roomOf(app, n)!.currentState.events.get("m.room.member")?.keys() ?? [])];
const unreadOf = (app: App, n: number) => roomOf(app, n)!.getUnreadNotificationCount();
const newestOf = (server: QuickServer, n: number, count: number) => server.chat(n).events.slice(-count).map((e) => e.event_id);
/** All the app sees of the account. A timeline may begin earlier or later: what
 *  comes before it is loaded with its token. */
const picture = (app: App) => (app.service.getRooms() as SdkRoom[]).map((room) => {
  const events = room.getLiveTimeline().getEvents().map((e) => e.getId());
  return {
    id: room.roomId, name: room.name, me: room.getMyMembership(), unread: room.getUnreadNotificationCount(),
    members: room.getJoinedMemberCount(), events: events.slice(-4),
    leadsOn: room.getLiveTimeline().getPaginationToken("b")?.replace(/^\w+-/, "") === events[0],
    state: [...room.currentState.events].flatMap(([type, byKey]) => [...byKey].map(([key, e]) => `${type}|${key}|${e.getId()}`)).sort(),
  };
}).sort((a, b) => (a.id < b.id ? -1 : 1));

describe("the newest chats ahead of the first /sync", () => {
  const apps: App[] = [];
  const opened = async (...args: Parameters<typeof open>) => {
    const phone = await open(...args);
    apps.push(phone.app);
    return phone;
  };
  beforeEach(() => {
    freshPhone();
    useVirtualClock();
    muteConsole();
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  });
  afterEach(() => {
    for (const app of apps.splice(0)) app.service.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("come within seconds, complete enough to be used", async () => {
    const { app, shown } = await opened(new QuickServer());
    await advance(START_AFTER_MS + 2_000);

    expect(app.loadedAtS()).toBeNull();
    expect(shown).toHaveLength(30);
    expect(new Set(shown).size).toBe(30);
    expect(app.service.getRooms()).toHaveLength(30);
    for (const id of shown) expect((app.service.getRoom(id) as SdkRoom).getMyMembership()).toBe("join");
    expect(eventsOf(app, 39)).toHaveLength(4);
    expect(unreadOf(app, 39)).toBe(2);
    expect(unreadOf(app, 36)).toBe(0);
    // Encrypted: everybody's keys depend on the complete list of members.
    expect(membersOf(app, 37)).toHaveLength(6);
    expect(roomOf(app, 37)!.currentState.events.get("m.room.encryption")?.size).toBe(6);
    // Not encrypted because of its size, which the SDK has to know.
    expect(roomOf(app, 38)!.getJoinedMemberCount()).toBe(62);
    expect(membersOf(app, 38).length).toBeLessThan(5);
  });

  it("leave the account as it is without them", async () => {
    const pictures = [];
    for (const quick of [true, false]) {
      freshPhone();
      const server = new QuickServer();
      // An invitation, a chat somebody put me out of, and one I left.
      server.member(36, "invite", PEER);
      server.member(35, "leave", PEER);
      server.member(34, "leave");
      const { app } = await opened(server, { quick });
      // The server has begun with its answer. Two more messages, and the new
      // member is not in the four events the phone gets first.
      await advance(1_000);
      server.say(38, "one more");
      server.say(38, "and another");
      await advance(20_000);
      server.say(39, "while the account is loaded");
      server.say(38, "from me", ME);
      server.add(server.chat(37), "m.room.name", PEER, { name: "Renamed" }, "");
      server.say(3, "in a chat that is not among the newest");
      for (let i = 0; i < 9; i++) server.say(33, `many ${i}`);
      server.member(36, "join");
      server.member(32, "leave", PEER);
      server.member(31, "leave");
      server.member(2, "invite", PEER);
      server.chat(39).readUpTo = newestOf(server, 39, 1)[0];
      expect(await untilLoaded(app)).toBeGreaterThan(100);
      await advance(10_000);
      pictures.push(picture(app));
    }
    expect(pictures[0]).toEqual(pictures[1]);
    expect(pictures[0].map(({ me }) => me).sort().filter((me) => me !== "join")).toEqual(["invite", "leave", "leave", "leave"]);
  });

  describe("messages", () => {
    it("come at once, each of them once", async () => {
      const server = new QuickServer();
      const { app, news, shown, unread } = await opened(server);
      await advance(20_000);
      expect(news).toEqual([]);
      const [first, second] = [server.say(39, "news"), server.say(39, "more news")];
      const other = server.say(3, "a chat from further down");
      await advance(2_000);
      expect(news).toEqual([first, second]);
      expect(unreadOf(app, 39)).toBe(4);
      // Comes into the list with this message, which is no news for a chat just added.
      expect(shown).toHaveLength(31);
      expect(eventsOf(app, 3).slice(-1)).toEqual([other]);

      await untilLoaded(app);
      expect(unread).toEqual([4]);
      await advance(10_000);
      expect(news).toEqual([first, second]);
      expect(eventsOf(app, 39)).toEqual(newestOf(server, 39, 6));
      expect(unreadOf(app, 39)).toBe(4);
    });

    it("come all when more arrive at a time than an answer holds", async () => {
      const server = new QuickServer();
      const { app, news, resets } = await opened(server);
      await advance(20_000);
      const ids = Array.from({ length: 9 }, (_, i) => server.say(39, `one of many ${i}`));
      await advance(2_000);
      expect(news).toEqual(ids);
      expect(unreadOf(app, 39)).toBe(11);
      await untilLoaded(app);
      await advance(10_000);
      expect(resets).toEqual([]);
      expect(news).toEqual(ids);
      expect(eventsOf(app, 39)).toEqual(newestOf(server, 39, 13));
      expect(unreadOf(app, 39)).toBe(11);
    });

    it("go on while the server takes long for its second answer", async () => {
      const server = new QuickServer(BUILD_MS, { catchUpMs: 90_000 });
      const { app, news } = await opened(server);
      await untilLoaded(app);
      // One chat from sliding sync, one that came with the account.
      const ids = [server.say(39, "news"), server.say(3, "news")];
      await advance(2_000);
      expect([...news].sort()).toEqual([...ids].sort());
      expect(eventsOf(app, 3)).toEqual(newestOf(server, 3, 5));
      await advance(120_000);
      expect([...news].sort()).toEqual([...ids].sort());
      expect([unreadOf(app, 39), unreadOf(app, 3)]).toEqual([3, 1]);
      const { length } = server.sliding;
      server.say(39, "the rest is for the normal /sync");
      await advance(10_000);
      expect(server.sliding).toHaveLength(length);
      expect(news).toHaveLength(3);
    });

    it("from before the chats were asked for are no reason to begin a chat anew", async () => {
      const server = new QuickServer();
      const { app, resets } = await opened(server);
      await advance(1_000);
      // The server has begun with its answer: that one ends before these.
      for (let i = 0; i < 6; i++) server.say(39, `early ${i}`);
      await untilLoaded(app);
      expect(eventsOf(app, 39)).toEqual(newestOf(server, 39, 4));
      // Two unread ones in the first answer, which were not among the last four.
      await advance(10_000);
      expect(unreadOf(app, 39)).toBe(8);
      expect(resets).toEqual([]);
    });

    it("that nobody has seen leave a gap to be filled, when the first /sync had to begin anew", async () => {
      const server = new QuickServer();
      const { app, resets } = await opened(server);
      await advance(20_000);
      server.hasSlidingSync = false;
      server.restart();
      const missed = Array.from({ length: 6 }, (_, i) => server.say(39, `missed ${i}`));
      server.startOver();
      await untilLoaded(app);
      await advance(10_000);
      expect(eventsOf(app, 39)).toEqual(missed.slice(-4));
      expect(resets).toEqual([`!r39:hs before-${missed[2]}`]);
      expect(unreadOf(app, 39)).toBe(8);
    });

    it("that arrive later from here than with the account do not begin the chat anew", async () => {
      const server = new QuickServer();
      const { app, resets } = await opened(server);
      await advance(BUILD_MS - 10_000);
      server.slideMs = () => 30_000;
      const first = server.say(39, "on its way for long");
      await advance(1_000);
      const others = Array.from({ length: 5 }, (_, i) => server.say(39, `later ${i}`));
      server.startOver();
      await untilLoaded(app);
      expect(eventsOf(app, 39)).toEqual(others.slice(-4));
      resets.length = 0;
      await advance(20_000);
      expect(eventsOf(app, 39)).not.toContain(first);
      expect(eventsOf(app, 39)).toEqual(others.slice(-4));
      expect(resets).toEqual([]);
      expect(unreadOf(app, 39)).toBe(8);
    });

    it("of mine are there once, also when the server confirms them after the switch", async () => {
      const server = new QuickServer(40_000);
      const { app, echoes } = await opened(server);
      await advance(20_000);
      const text = (body: string) => app.service.sendEncryptedText("!r39:hs", { msgtype: "m.text", body }, `txn-${body}`);
      const quick = text("confirmed at once");
      await advance(2_000);
      expect(echoes).toEqual([await quick]);
      await advance(14_000);
      server.sendMs = 12_000;
      const slow = text("confirmed late");
      await advance(20_000);
      expect(app.loadedAtS()).not.toBeNull();
      const [one, other] = await Promise.all([quick, slow]);
      expect(eventsOf(app, 39).slice(-2)).toEqual([one, other]);
      expect(eventsOf(app, 39)).toEqual(newestOf(server, 39, 6));
      expect(unreadOf(app, 39)).toBe(0);
    });
  });

  it("keep the state they have when the answers to come begin before it", async () => {
    const server = new QuickServer(BUILD_MS, { catchUpMs: 60_000 });
    const { app } = await opened(server);
    const change = async (n: number, name: string) => {
      server.add(server.chat(n), "m.room.name", PEER, { name: `${name} at first` }, "");
      server.member(n, "leave", PEER);
      server.member(n, "invite", PEER);
      server.member(n, "join");
      for (let i = 0; i < 3; i++) server.say(n, `${i}`);
      server.add(server.chat(n), "m.room.name", PEER, { name }, "");
      await advance(2_000);
      expect(roomOf(app, n)!.name).toBe(name);
    };
    const seen: string[] = [];
    await advance(20_000);
    // In the second answer, of a chat from here and one that the first answer brought.
    await change(36, "Second");
    await untilLoaded(app);
    // The server has begun with the second answer: these are in the third.
    await change(37, "Third");
    await change(3, "Third, older chat");
    app.service.client!.on("Room.myMembership" as never, ((room: SdkRoom, membership: string) => {
      seen.push(`${room.roomId} ${membership}`);
    }) as never);
    app.service.client!.on("RoomState.events" as never, ((event: { getType(): string; getContent(): { name?: string } }) => {
      if (event.getType() === "m.room.name") seen.push(String(event.getContent().name));
    }) as never);
    await advance(120_000);
    expect(seen).toEqual([]);
    expect([36, 37, 3].map((n) => roomOf(app, n)!.name)).toEqual(["Second", "Third", "Third, older chat"]);
    for (const n of [36, 37, 3]) expect(eventsOf(app, n).slice(-4)).toEqual(newestOf(server, n, 4));
    // From then on /sync alone counts, also when a name is used again.
    server.add(server.chat(37), "m.room.name", PEER, { name: "Chat 37" }, "");
    await advance(40_000);
    expect(roomOf(app, 37)!.name).toBe("Chat 37");
  });

  describe("calls", () => {
    it("ring at once, also in a chat from further down", async () => {
      const server = new QuickServer();
      const { app, rings, rangAtS } = await opened(server);
      await advance(20_000);
      server.call(36, "a");
      await advance(1_000);
      server.call(3, "b");
      await advance(2_000);
      expect(app.loadedAtS()).toBeNull();
      expect(rings).toEqual([`!r36:hs a ${PEER}`, `!r3:hs b ${PEER}`]);
      expect(rangAtS[1]).toBeLessThanOrEqual(25);
      await untilLoaded(app);
      await advance(10_000);
      expect(rings).toHaveLength(2);
    });

    it("ring when the answer holds only the end of what came with them", async () => {
      const server = new QuickServer();
      const { rings } = await opened(server);
      await advance(20_000);
      server.call(36, "a", 7);
      server.call(3, "b", 7);
      await advance(2_000);
      expect(rings).toEqual([`!r36:hs a ${PEER}`, `!r3:hs b ${PEER}`]);
    });

    it("ring while the SDK works through the account", async () => {
      const server = new QuickServer();
      const { app, rings } = await opened(server);
      await advance(BUILD_MS - 10_000);
      // A slow phone: after each part of the answer others have their turn.
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => (now += 10));
      let goOn!: () => void;
      const tapped = new Promise<void>((resolve) => { goOn = resolve; });
      const wait = async (ms: number) => {
        for (let t = 0; t < ms; t += 200) {
          openChatFirst(tapped);
          await advance(200, 200);
        }
      };
      while (app.service.hasAllRooms()) await wait(200);
      const ids = [server.say(36, "news"), server.say(3, "news")];
      server.call(36, "a");
      server.call(3, "b");
      await wait(2_000);
      expect(app.loadedAtS()).toBeNull();
      expect(rings).toEqual([`!r36:hs a ${PEER}`, `!r3:hs b ${PEER}`]);

      goOn();
      await untilLoaded(app);
      await advance(10_000);
      expect(app.service.getRooms()).toHaveLength(CHATS);
      expect(rings).toHaveLength(2);
      expect(eventsOf(app, 36)).toEqual(newestOf(server, 36, 7));
      expect(eventsOf(app, 3).slice(-4)).toEqual(newestOf(server, 3, 4));
      expect(ids.map((id) => eventsOf(app, id.startsWith("$r36") ? 36 : 3).filter((e) => e === id).length)).toEqual([1, 1]);
    });

    it("that are over do not ring", async () => {
      const server = new QuickServer();
      server.call(36, "yesterday");
      server.chat(36).events.slice(-2).forEach((event) => { event.origin_server_ts -= 86_400_000; });
      const { app, rings } = await opened(server);
      await untilLoaded(app);
      await advance(10_000);
      expect(rings).toEqual([]);
      expect(server.pages).toEqual([]);
    });
  });

  describe("membership", () => {
    it("an invitation accepted on another device is a chat, and no invitation again", async () => {
      const server = new QuickServer();
      server.member(36, "invite", PEER);
      const { app } = await opened(server);
      await advance(20_000);
      expect(roomOf(app, 36)).toBeNull();
      server.member(36, "join");
      server.say(36, "welcome");
      await advance(3_000);
      const seen: string[] = [];
      app.service.client!.on("Room.myMembership" as never, ((room: SdkRoom, membership: string) => {
        if (room.roomId === "!r36:hs") seen.push(membership);
      }) as never);
      expect(roomOf(app, 36)!.getMyMembership()).toBe("join");
      await untilLoaded(app);
      await advance(10_000);
      expect(seen).toEqual([]);
      expect(roomOf(app, 36)!.getMyMembership()).toBe("join");
      expect(eventsOf(app, 36)).toEqual(newestOf(server, 36, 4));
    });

    it("a chat left meanwhile does not come back with the account", async () => {
      const server = new QuickServer();
      const { app } = await opened(server);
      await advance(20_000);
      server.member(36, "leave", PEER);
      server.member(35, "leave");
      await advance(2_000);
      expect([36, 35].map((n) => roomOf(app, n)!.getMyMembership())).toEqual(["leave", "leave"]);
      // Left and deleted on this phone.
      server.member(34, "leave");
      await advance(2_000);
      (app.service.client as unknown as { store: { removeRoom(id: string): void } }).store.removeRoom("!r34:hs");
      const seen: string[] = [];
      app.service.client!.on("Room.myMembership" as never, ((room: SdkRoom, membership: string) => {
        seen.push(`${room.roomId} ${membership}`);
      }) as never);
      await untilLoaded(app);
      await advance(10_000);
      expect(seen.filter((change) => /!r3[456]:hs join/.test(change))).toEqual([]);
      expect([36, 35].map((n) => roomOf(app, n)!.getMyMembership())).toEqual(["leave", "leave"]);
    });

    it("a chat somebody put me out of long ago is not one of the newest", async () => {
      const server = new QuickServer();
      server.member(36, "leave", PEER);
      const { app, shown } = await opened(server);
      await advance(20_000);
      expect(shown).not.toContain("!r36:hs");
      expect(roomOf(app, 36)).toBeNull();
      await untilLoaded(app);
      expect(roomOf(app, 36)!.getMyMembership()).toBe("leave");
    });

    it("a group that is no longer large counts as large until all its members are here", async () => {
      const server = new QuickServer();
      const { app } = await opened(server);
      await advance(20_000);
      const counts: string[] = [];
      const room = roomOf(app, 38)!;
      app.service.client!.on("RoomState.events" as never, (() => {
        counts.push(`${room.getJoinedMemberCount() >= 50} ${membersOf(app, 38).length >= 49}`);
      }) as never);
      for (let i = 1; i <= 13; i++) server.add(server.chat(38), "m.room.member", `@p${i}:hs`, { membership: "leave" }, `@p${i}:hs`);
      await advance(3_000);
      // The server sends the others only together with something new.
      expect([room.getJoinedMemberCount(), membersOf(app, 38).length < 49]).toEqual([50, true]);
      server.say(38, "news");
      await advance(3_000);
      expect(app.loadedAtS()).toBeNull();
      expect(room.getJoinedMemberCount()).toBe(49);
      // Never small with members missing: some could not read what is sent then.
      expect(counts).not.toContain("false false");
      expect(counts).toContain("true false");
    });

    it("the size of a large group follows its members again when /sync has brought them all", async () => {
      const server = new QuickServer();
      const { app } = await opened(server);
      await untilLoaded(app);
      expect(roomOf(app, 38)!.getJoinedMemberCount()).toBe(62);
      server.add(server.chat(38), "m.room.member", "@p5:hs", { membership: "leave" }, "@p5:hs");
      await advance(40_000);
      expect(roomOf(app, 38)!.getJoinedMemberCount()).toBe(61);
    });

    it("a large group I enter meanwhile counts as large until /sync has brought its members", async () => {
      const server = new QuickServer(BUILD_MS, { catchUpMs: 60_000 });
      server.member(38, "leave", PEER);
      const { app } = await opened(server);
      await advance(20_000);
      // Somebody had put me out of one of them, the other is new.
      server.member(38, "join");
      const entered = server.start("!new:hs", [PEER, ...Array.from({ length: 60 }, (_, i) => `@q${i}:hs`)]);
      server.add(entered, "m.room.member", ME, { membership: "join" }, ME);
      await untilLoaded(app);
      const rooms = () => [roomOf(app, 38)!, app.service.getRoom("!new:hs") as SdkRoom];
      const known = () => rooms().map((room) => room.currentState.events.get("m.room.member")!.size > 60);
      expect(known()).toEqual([false, false]);
      expect(rooms().map((room) => room.getJoinedMemberCount())).toEqual([62, 62]);
      await advance(120_000);
      expect(known()).toEqual([true, true]);
      server.add(server.chat(38), "m.room.member", "@p5:hs", { membership: "leave" }, "@p5:hs");
      server.add(entered, "m.room.member", "@q5:hs", { membership: "leave" }, "@q5:hs");
      await advance(40_000);
      expect(rooms().map((room) => room.getJoinedMemberCount())).toEqual([61, 61]);
    });
  });

  describe("the connection", () => {
    it("starts over when the server has forgotten it", async () => {
      const server = new QuickServer();
      const { app, news, unread } = await opened(server);
      await advance(20_000);
      server.restart();
      const id = server.say(39, "after the restart");
      await advance(30_000);
      expect(news).toEqual([id]);
      expect(eventsOf(app, 39).filter((e) => e === id)).toHaveLength(1);
      expect(unreadOf(app, 39)).toBe(3);
      expect(app.service.getRooms()).toHaveLength(30);
      await untilLoaded(app);
      expect(unread).toEqual([3]);
    });

    it("comes back although the network fails at first", async () => {
      const server = new QuickServer();
      const slide = vi.spyOn(server as unknown as { slide(): Promise<Response> }, "slide");
      for (let i = 0; i < 3; i++) slide.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      const { app, shown } = await opened(server);
      await advance(20_000);
      expect(shown).toEqual([]);
      await advance(25_000);
      expect(app.loadedAtS()).toBeNull();
      expect(shown).toHaveLength(30);
      // Later the phone says itself that it is online again.
      slide.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      server.say(3, "the answer to this gets lost");
      await advance(15_000, 200);
      server.restart();
      await advance(1_000, 200);
      const { length } = server.sliding;
      window.dispatchEvent(new Event("online"));
      await advance(1_000, 200);
      expect(server.sliding.length).toBeGreaterThan(length);
    });

    it.each(["networkSwitched", "returned"] as const)("is used again at once after %s, and nothing is missed", async (signal) => {
      const server = new QuickServer(300_000);
      const { app, news, rings } = await opened(server);
      await advance(20_000);
      // What runs on the old connection never ends.
      server.isAway = true;
      await advance(16_000);
      const ids = Array.from({ length: 6 }, (_, i) => server.say(39, `missed ${i}`));
      server.call(36, "a");
      await advance(2_000);
      expect(news).toEqual([]);
      server.isAway = false;
      app.service[signal]();
      await advance(1_000);
      expect(news.slice(0, 6)).toEqual(ids);
      expect(rings).toEqual([`!r36:hs a ${PEER}`]);
      // Also out of the pause after a failure.
      server.restart();
      await advance(1_000);
      const last = server.say(39, "after the failure");
      app.service[signal]();
      await advance(1_000);
      expect(news).toContain(last);
    });

    it("goes on without a chat that is too much for the line", async () => {
      const server = new QuickServer(300_000);
      for (let i = 0; i < 2; i++) server.start(`!group${i}:hs`, [ME, PEER, "@p1:hs", "@p2:hs"]);
      server.slideMs = (rooms) => (rooms["!r37:hs"]?.timeline.length ? 60_000 : 0);
      const { app, shown, rings } = await opened(server);
      await advance(60_000);
      // The other two came in one answer, before it.
      expect(shown).toHaveLength(29);
      expect(shown).toEqual(expect.arrayContaining(["!group0:hs", "!group1:hs"]));
      server.call(36, "a");
      server.say(37, "in the chat that is left out");
      await advance(2_000);
      expect(rings).toHaveLength(1);
      expect(server.sliding.filter((request) => "!r37:hs" in request.room_subscriptions)).toHaveLength(1);
      expect(roomOf(app, 37)).toBeNull();
      await untilLoaded(app);
      await advance(10_000);
      expect(eventsOf(app, 37)).toEqual(newestOf(server, 37, 5));
    });

    it("does not ask for chats that the account has brought meanwhile", async () => {
      // The list arrives after the account.
      const late = Object.assign(new QuickServer(4_000), { slideMs: () => 6_000 });
      const { app, shown } = await opened(late);
      await untilLoaded(app);
      await advance(60_000);
      expect(late.sliding).toHaveLength(1);
      expect(shown).toEqual([]);

      // The account arrives before the encrypted groups, which come last from here.
      freshPhone();
      const server = Object.assign(new QuickServer(3_500), { slideMs: () => 1_000 });
      for (let i = 0; i < 6; i++) server.start(`!group${i}:hs`, [ME, PEER, "@p1:hs", "@p2:hs"]);
      const other = await opened(server);
      await untilLoaded(other.app);
      await advance(60_000);
      const asked = Object.keys(server.sliding[server.sliding.length - 1].room_subscriptions);
      expect(asked.length).toBeGreaterThan(20);
      expect(asked.filter((id) => id.startsWith("!group"))).toEqual([]);
      expect(other.app.service.getRooms()).toHaveLength(CHATS + 6);
    });

    it("is not opened when the whole account is there in time", async () => {
      const server = new QuickServer(1_000);
      const { app, shown } = await opened(server);
      await untilLoaded(app);
      await advance(60_000);
      expect(server.sliding).toEqual([]);
      expect(shown).toEqual([]);
      expect(app.service.getRooms()).toHaveLength(CHATS);
    });

    it("is tried once with a server that does not have it, and the account loads as before", async () => {
      const server = new QuickServer();
      server.hasSlidingSync = false;
      const asked = vi.spyOn(server as unknown as { slide(): Promise<Response> }, "slide");
      const { app, shown } = await opened(server);
      expect(await untilLoaded(app)).toBeGreaterThan(100);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(shown).toEqual([]);
      expect(app.service.getRooms()).toHaveLength(CHATS);
    });

    it("ends with signing out", async () => {
      const server = new QuickServer();
      const { app } = await opened(server);
      await advance(20_000);
      app.service.destroy();
      const count = server.sliding.length;
      server.say(39, "for nobody");
      await advance(60_000);
      expect(server.sliding).toHaveLength(count);
    });
  });
});
