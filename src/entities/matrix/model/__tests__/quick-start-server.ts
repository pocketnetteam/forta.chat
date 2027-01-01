/**
 * A simulated Synapse that has sliding sync, for quick-start.test.ts. What it
 * answers was compared with Synapse 1.148.0.
 */
import { hexEncode } from "@/shared/lib/matrix/functions";
import { SimServer, type ServerOptions } from "./first-sync-harness";

export const MY_ADDRESS = "PMyAddress";
export const ME = `@${hexEncode(MY_ADDRESS)}:hs`;
export const PEER = `@${hexEncode("PPeerAddress")}:hs`;
export const CHATS = 40;
export const BUILD_MS = 120_000;
/** Messages of a chat in one answer. */
const LIMIT = 4;
const DAY_MS = 86_400_000;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export interface Ev {
  type: string; state_key?: string; sender: string; event_id: string; origin_server_ts: number;
  content: Record<string, unknown>; transaction_id?: string;
}
export interface SimChat { id: string; members: string[]; events: Ev[]; readUpTo?: string }
interface Wanted { timeline_limit: number; required_state: [string, string][] }
export interface SlidingRequest {
  pos: string | null; lists: { newest: Wanted }; room_subscriptions: Record<string, Wanted>; atS: number;
}
/** What a sync token stands for: the number of events of each chat, and my receipt in it. */
interface Point { upTo: number[]; read: Array<string | undefined> }

/** Chats !r0 (oldest) to !r39 (newest) with six messages, the second from me.
 *  !r38 is a large group that got a new member just before the last three, !r37
 *  an encrypted one with a key of each member, the others are private. */
export class QuickServer extends SimServer {
  readonly chats: SimChat[] = [];
  readonly sliding: SlidingRequest[] = [];
  /** Requests for older messages. */
  readonly pages: string[] = [];
  hasSlidingSync = true;
  /** Time a finished sliding sync answer with these chats needs to arrive. */
  slideMs: (rooms: Record<string, { timeline: object[] }>) => number = () => 0;
  /** Time until the server has a sent message, and then until it is confirmed. */
  storeMs = 0;
  sendMs = 0;
  private epoch = 0;
  /** "s1" is the answer to the first /sync. */
  private readonly tokens = new Map<string, Point>();
  /** Of each chat: the subscription it was answered for last, up to which event, and my receipt. */
  private sent = new Map<string, { wanted: string; limit: number; upTo: number; read?: string }>();

  constructor(buildMs = BUILD_MS, options: Partial<ServerOptions> = {}) {
    super({ buildMs, bodyMs: 1_000, ...options });
    const ts = Date.now() - DAY_MS;
    for (let n = 0; n < CHATS; n++) {
      const others = n === 38 ? 60 : n === 37 ? 5 : 1;
      const members = [ME, ...Array.from({ length: others }, (_, i) => (i ? `@p${i}:hs` : PEER))];
      const chat = this.start(`!r${n}:hs`, members, ts + n * 1_000);
      const at = chat.events[0].origin_server_ts;
      if (n === 37) for (const m of members) this.add(chat, "m.room.encryption", m, { keys: "k" }, `pcrypto.${m}`, at);
      for (let i = 0; i < 6; i++) {
        if (n === 38 && i === 3) this.add(chat, "m.room.member", "@new:hs", { membership: "join" }, "@new:hs", at);
        this.add(chat, "m.room.message", i === 1 ? ME : PEER, { msgtype: "m.text", body: `m${n}-${i}` }, undefined, at + i);
      }
    }
    this.chat(38).members.push("@new:hs");
    // Two unread messages in !r39, none in the others.
    for (const chat of this.chats) chat.readUpTo = chat.events[chat.events.length - (chat.id === "!r39:hs" ? 3 : 1)].event_id;
  }

  /** A chat of these members. */
  start(id: string, members: string[], ts = Date.now()): SimChat {
    const chat: SimChat = { id, members, events: [] };
    this.chats.push(chat);
    this.add(chat, "m.room.create", PEER, { creator: PEER }, "", ts);
    this.add(chat, "m.room.name", PEER, { name: `Chat ${this.chats.length - 1}` }, "", ts);
    for (const m of members) this.add(chat, "m.room.member", m, { membership: "join" }, m, ts);
    return chat;
  }

  add(chat: SimChat, type: string, sender: string, content: Record<string, unknown>, state_key?: string, ts = Date.now()): Ev {
    const event: Ev = {
      type, sender, content, event_id: `$${chat.id.slice(1, -3)}-${chat.events.length}`, origin_server_ts: ts,
      ...(state_key === undefined ? {} : { state_key }),
    };
    chat.events.push(event);
    return event;
  }
  chat(n: number): SimChat { return this.chats[n]; }
  say(n: number, body: string, sender = PEER): string {
    return this.add(this.chats[n], "m.room.message", sender, { msgtype: "m.text", body }).event_id;
  }
  /** My membership changes, by me or by `sender`. */
  member(n: number, membership: string, sender = ME): string {
    return this.add(this.chats[n], "m.room.member", sender, { membership }, ME).event_id;
  }
  /** The peer calls, and sends so many network addresses at once. */
  call(n: number, callId: string, candidates = 1): void {
    const content = { call_id: callId, version: "1", party_id: "p" };
    this.add(this.chats[n], "m.call.invite", PEER, { ...content, lifetime: 60_000, offer: { type: "offer", sdp: "" } });
    for (let i = 0; i < candidates; i++) this.add(this.chats[n], "m.call.candidates", PEER, { ...content, candidates: [] });
  }

  /** Cuts the long polls and forgets where the phone was. */
  restart(): void { this.epoch++; }

  /** The server computes the first answer anew, with what has happened since. */
  startOver(): void { this.tokens.set("s1", this.now()); }
  /** The same for a phone that asks for it again. */
  forget(): void { this.tokens.clear(); }
  private now(): Point {
    return { upTo: this.chats.map((chat) => chat.events.length), read: this.chats.map((chat) => chat.readUpTo) };
  }

  /** As the phone gets an event. */
  private out({ transaction_id, ...event }: Ev): object {
    return { ...event, unsigned: { age: Date.now() - event.origin_server_ts, ...(transaction_id ? { transaction_id } : {}) } };
  }
  /** Current state of these types, at the time before event `until`. */
  private stateOf(chat: SimChat, until: number, isWanted: (e: Ev) => boolean = () => true): Ev[] {
    const state = new Map<string, Ev>();
    for (const e of chat.events.slice(0, until)) if (e.state_key !== undefined) state.set(`${e.type}|${e.state_key}`, e);
    return [...state.values()].filter(isWanted);
  }
  private mine(chat: SimChat, until = chat.events.length): Ev | undefined {
    return this.stateOf(chat, until, (e) => e.type === "m.room.member" && e.state_key === ME)[0];
  }
  /** Nobody sees what comes after they have left. */
  private endOf(chat: SimChat): number {
    const mine = this.mine(chat);
    return mine && ["leave", "ban"].includes(String(mine.content.membership)) ? chat.events.indexOf(mine) + 1 : chat.events.length;
  }
  private unread(chat: SimChat, until: number, readUpTo: string | undefined): number {
    const read = chat.events.findIndex((e) => e.event_id === readUpTo);
    const own = chat.events.slice(0, until).map((e) => e.sender).lastIndexOf(ME);
    return chat.events.slice(Math.max(read, own) + 1, until).filter((e) => e.type === "m.room.message").length;
  }
  private receipt(readUpTo: string): object {
    return { type: "m.receipt", content: { [readUpTo]: { "m.read": { [ME]: { ts: Number(readUpTo.split("-")[1]) } } } } };
  }

  /** The chat in a /sync answer that goes from one point to another. */
  private put(rooms: Record<string, Record<string, unknown>>, n: number, from: number | null, to: Point): void {
    const chat = this.chats[n];
    const until = Math.min(to.upTo[n], this.endOf(chat));
    const mine = this.mine(chat, until);
    const was = from === null ? undefined : this.mine(chat, from)?.content.membership;
    const isNew = was !== "join";
    const first = Math.max(isNew ? 0 : from!, until - LIMIT);
    const limited = isNew || until - from! > LIMIT;
    const timeline = { events: chat.events.slice(first, until).map((e) => this.out(e)), limited, prev_batch: `before-${chat.events[first]?.event_id}` };
    const state = { events: limited ? this.stateOf(chat, first).map((e) => this.out(e)) : [] };
    const membership = mine?.content.membership;
    if (membership === "invite") {
      rooms.invite[chat.id] = { invite_state: { events: [
        { type: "m.room.name", state_key: "", sender: PEER, content: { name: `Chat ${n}` } }, this.out(mine!),
      ] } };
    } else if (membership === "join") {
      rooms.join[chat.id] = {
        state, timeline, ephemeral: { events: to.read[n] ? [this.receipt(to.read[n]!)] : [] }, account_data: { events: [] }, summary: {},
        unread_notifications: { notification_count: this.unread(chat, until, to.read[n]), highlight_count: 0 },
      };
    // Of chats I have left in the past only those that somebody put me out of.
    } else if (mine && (was === "join" || mine.sender !== ME)) {
      rooms.leave[chat.id] = { state, timeline, account_data: { events: [] } };
    }
  }

  override firstBody(): string {
    const rooms = { join: {}, invite: {}, leave: {} };
    const point = this.tokens.get("s1")!;
    for (let n = 0; n < point.upTo.length; n++) this.put(rooms, n, null, point);
    return JSON.stringify({ next_batch: "s1", rooms });
  }

  protected override async answer(url: URL, init?: RequestInit): Promise<Response> {
    if (url.pathname.endsWith("/org.matrix.simplified_msc3575/sync")) return this.slide(url, init);
    if (url.pathname.endsWith("/login")) return json({ user_id: ME, access_token: "t", device_id: "D" });
    const since = url.searchParams.get("since");
    if (since) return this.catchUp(since, url, init);
    if (url.pathname.endsWith("/sync") && !this.tokens.has("s1")) this.startOver();
    const [, id, what, , txn] = /\/rooms\/([^/]+)\/(messages|send)(\/[^/]+\/(.+))?$/.exec(decodeURIComponent(url.pathname)) ?? [];
    if (what === "messages") return this.page(id, url);
    if (what === "send") return this.send(id, txn, init);
    return super.answer(url, init);
  }

  private page(id: string, { searchParams }: URL): Response {
    const { events } = this.chats.find((chat) => chat.id === id)!;
    const from = events.findIndex((e) => e.event_id === searchParams.get("from")!.replace(/^\w+-/, ""));
    this.pages.push(id);
    const first = Math.max(0, from - Number(searchParams.get("limit")));
    return json({ chunk: events.slice(first, from).reverse().map((e) => this.out(e)), end: `before-${events[first]?.event_id}` });
  }

  private async send(id: string, txn: string, init?: RequestInit): Promise<Response> {
    await this.reach(init);
    await this.wait(this.storeMs, init);
    const chat = this.chats.find((c) => c.id === id)!;
    const event = chat.events.find((e) => e.transaction_id === txn)
      ?? this.add(chat, "m.room.message", ME, JSON.parse(String(init?.body)));
    event.transaction_id = txn;
    await this.wait(this.sendMs, init);
    return json({ event_id: event.event_id });
  }

  /** What has happened since, whether the phone knows it already or not. */
  private async catchUp(since: string, url: URL, init?: RequestInit): Promise<Response> {
    const known = this.tokens.get(since)!;
    const isNews = (chat: SimChat, n: number) => chat.events.length > (known.upTo[n] ?? 0) || chat.readUpTo !== known.read[n];
    await this.until(url, init, () => this.chats.some(isNews));
    const rooms = { join: {}, invite: {}, leave: {} };
    const next_batch = `s${this.tokens.size + 1}`;
    // The answer ends where the server was when it began with it.
    const point = this.now();
    this.tokens.set(next_batch, point);
    if (since === "s1") await this.wait(this.o.catchUpMs ?? 0, init);
    for (const [n, chat] of this.chats.entries()) if (isNews(chat, n)) this.put(rooms, n, known.upTo[n] ?? 0, point);
    return json({ next_batch, rooms });
  }

  private wait(ms: number, init?: RequestInit): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); });
    });
  }
  /** A long poll: ends with news or after the time the client allows. */
  private async until(url: URL, init: RequestInit | undefined, isNews: () => boolean): Promise<void> {
    const end = Date.now() + Number(url.searchParams.get("timeout") ?? 0);
    const { epoch } = this;
    while (!isNews() && Date.now() < end) {
      await this.wait(200, init);
      if (epoch !== this.epoch) throw new TypeError("network error");
    }
  }

  private async slide(url: URL, init?: RequestInit): Promise<Response> {
    if (!this.hasSlidingSync) return json({ errcode: "M_UNRECOGNIZED", error: "Unrecognized request" }, 404);
    const pos = url.searchParams.get("pos");
    const request: SlidingRequest = { pos, atS: this.nowS(), ...JSON.parse(String(init?.body)) };
    this.sliding.push(request);
    await this.reach(init);
    if (pos !== null && !pos.startsWith(`${this.epoch}/`)) return json({ errcode: "M_UNKNOWN_POS", error: "Unknown position" }, 400);
    if (pos === null) this.sent.clear();
    let answer = this.slidingAnswer(request);
    const isNews = () => Object.keys({ ...answer.rooms, ...answer.extensions.receipts.rooms }).length > 0;
    await this.until(url, init, () => isNews() || !(answer = this.slidingAnswer(request)));
    const ms = this.slideMs(answer.rooms);
    if (ms > 0) await this.wait(ms, init);
    return json(answer);
  }
  /** Without a network the requests hang, but for the first /sync. */
  private reach(init?: RequestInit): Promise<void> {
    return this.isAway ? new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }) : Promise.resolve();
  }
  isAway = false;

  private slidingAnswer({ lists: { newest }, room_subscriptions }: SlidingRequest) {
    const last = (chat: SimChat) => chat.events[this.endOf(chat) - 1].origin_server_ts;
    const isListed = (chat: SimChat) => {
      const mine = this.mine(chat);
      return mine?.content.membership === "join" || (mine?.content.membership === "leave" && mine.sender !== ME);
    };
    const listed = this.chats.filter(isListed).sort((a, b) => last(b) - last(a)).slice(0, 30);
    const rooms: Record<string, { timeline: object[]; [part: string]: unknown }> = {};
    const receipts: Record<string, unknown> = {};
    for (const chat of this.chats) {
      const wanted = room_subscriptions[chat.id] ?? (listed.includes(chat) ? newest : null);
      if (!wanted) continue;
      const before = this.sent.get(chat.id);
      const key = JSON.stringify(wanted);
      const to = this.endOf(chat);
      const isNew = !before || before.limit < wanted.timeline_limit;
      const isRead = wanted.timeline_limit > 0 && !!chat.readUpTo && (isNew || before.read !== chat.readUpTo);
      if (isRead) receipts[chat.id] = this.receipt(chat.readUpTo!);
      const read = isRead ? chat.readUpTo : before?.read;
      // More state is wanted, perhaps: that waits until there is something new.
      if (!isNew && before.upTo === to) {
        before.read = read;
        continue;
      }
      this.sent.set(chat.id, { wanted: key, limit: wanted.timeline_limit, upTo: to, read });
      const isWider = isNew || before.wanted !== key;
      const first = Math.max(isNew ? 0 : before.upTo, to - wanted.timeline_limit);
      const limited = isNew || to - before.upTo > wanted.timeline_limit;
      const timeline = wanted.timeline_limit ? chat.events.slice(first, to) : [];
      const isWanted = (e: Ev) => wanted.required_state.some(([type, stateKey]) => type === e.type && (
        stateKey === "*"
        // Synapse 1.148.0 forgets "$ME" when "$LAZY" is added to a chat it has already named.
        || (stateKey === "$ME" && e.state_key === ME && (!before || !isNew))
        || (stateKey === "$LAZY" && ((!isNew && !limited) || timeline.some((t) => t.sender === e.state_key)))));
      rooms[chat.id] = {
        ...(before ? {} : { initial: true }),
        required_state: this.stateOf(chat, to, (e) => isWanted(e) && (isWider || chat.events.indexOf(e) >= before.upTo)).map((e) => this.out(e)),
        timeline: timeline.map((e) => this.out(e)), notification_count: 0, highlight_count: 0,
        ...(!before || chat.events.slice(before.upTo, to).some((e) => e.type === "m.room.member")
          ? { joined_count: this.stateOf(chat, to, (e) => e.type === "m.room.member" && e.content.membership === "join").length } : {}),
        ...(limited && timeline.length > 0 ? { limited: true, prev_batch: `slide-${timeline[0].event_id}` } : {}),
      };
    }
    return {
      pos: `${this.epoch}/${this.sliding.length}`,
      lists: { newest: { count: this.chats.length, ops: [{ op: "SYNC", range: [0, 29], room_ids: listed.map((chat) => chat.id) }] } },
      rooms, extensions: { receipts: { rooms: receipts } },
    };
  }
}
