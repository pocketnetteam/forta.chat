/** What the quick start (quick-start.ts) knows of one chat, and the two forms in
 *  which chats come: of sliding sync and of the normal /sync. */

/** From this size on a group is not encrypted (matrix-crypto.ts). A smaller one
 *  needs all its members and all its keys, or some could not read a message sent
 *  now. */
export const OPEN_GROUP_MEMBERS = 50;

export interface RawEvent {
  type: string;
  state_key?: string;
  event_id?: string;
  sender?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown>;
  unsigned?: { age?: number };
}
export interface SlidingRoom {
  required_state?: RawEvent[];
  timeline?: RawEvent[];
  prev_batch?: string;
  limited?: boolean;
  joined_count?: number;
}
type Events = { events: RawEvent[] };
/** Of `state` and what follows, an invitation has only its own. */
export interface SyncRoom {
  state: Events;
  timeline: Events & { limited?: boolean; prev_batch?: string };
  invite_state?: Events;
  knock_state?: Events;
  unread_notifications?: { notification_count?: number; highlight_count?: number };
  [part: string]: unknown;
}

export const tsOf = (event: RawEvent): number => event.origin_server_ts ?? 0;

export class Chat {
  members = 0;
  isJoined = true;
  /** Its messages and members are asked for. */
  isSubscribed = false;
  /** They did not come in time, and are not asked for again. */
  isTooSlow = false;
  /** The SDK has only some members, see OPEN_GROUP_MEMBERS. */
  isPartial = false;
  /** /sync has brought it, with all its members. */
  isInSync = false;
  /** The SDK has it from here: what comes from now on is news. */
  isKnown = false;
  /** From the list, until the SDK gets the chat. */
  readonly stateOfList: RawEvent[] = [];
  private readonly events: RawEvent[] = [];
  private readUpTo: string | undefined;
  private unreadBefore = 0;

  constructor(private readonly me: string, private readonly isMuted: () => boolean) {}

  get isLarge(): boolean { return this.members >= OPEN_GROUP_MEMBERS; }
  get isEncryptedGroup(): boolean { return this.members > 2 && !this.isLarge; }
  get hasAllMembers(): boolean { return this.isInSync || !this.isPartial; }

  /** What decides whether and how the chat is asked for. */
  note({ required_state = [], timeline = [], joined_count }: SlidingRoom): void {
    if (joined_count !== undefined) this.members = joined_count;
    for (const { type, state_key, content } of [...timeline, ...required_state]) {
      if (type === "m.room.member" && state_key === this.me) this.isJoined = content?.membership === "join";
    }
    if (!this.isSubscribed) this.stateOfList.push(...required_state);
  }

  /** The SDK gets these messages, or has them. */
  add(timeline: RawEvent[], receipts: RawEvent | undefined): void {
    this.events.push(...timeline.filter(({ event_id }) => !this.hasEvent(event_id)));
    for (const [eventId, kinds] of Object.entries(receipts?.content ?? {})) {
      const isMine = Object.values(kinds as Record<string, Record<string, unknown>>).some((users) => this.me in users);
      if (isMine) this.readUpTo = eventId;
    }
  }

  hasEvent(id?: string): boolean { return this.events.some(({ event_id }) => event_id === id); }

  private countIn(events: readonly RawEvent[]): number {
    return this.isMuted() ? 0 : events.filter(({ type, sender }) => type === "m.room.message" && sender !== this.me).length;
  }

  /** Sliding sync has no unread counts, Synapse always says 0. This is how many
   *  came after what I have read or written last; when that is not among `events`,
   *  there are `before` more. */
  unread(before = this.unreadBefore, events: readonly RawEvent[] = this.events): number {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].sender === this.me || events[i].event_id === this.readUpTo) return this.countIn(events.slice(i + 1));
    }
    return before + this.countIn(events);
  }

  /** Whether the first answer of /sync has no later message than this. The server
   *  began it before the chat was asked for; a repeated one may be later. */
  isAheadOf(events: RawEvent[]): boolean {
    const last = events[events.length - 1];
    if (!last || this.hasEvent(last.event_id)) return true;
    return this.events.length > 0 && events.every((event) => tsOf(event) < tsOf(this.events[0]));
  }

  /** The unread messages when that answer counts `counted`, up to `last`. */
  unreadSince(counted: number, last: RawEvent | undefined): number {
    const end = this.events.findIndex(({ event_id }) => event_id === last?.event_id);
    this.unreadBefore = Math.max(0, counted - this.countIn(this.events.slice(0, end + 1)));
    return this.unread();
  }
}
