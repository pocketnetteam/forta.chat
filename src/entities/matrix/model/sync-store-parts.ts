/**
 * The saved copy of the account on its way from the store worker to the SDK.
 *
 * One message with all of it is unpacked in one go: with 5,000 chats 0.1 s on a
 * desktop and 0.4 s on a slowed-down processor, just after the list of chats
 * appeared, so the first tap had to wait for it. Here the chats travel in
 * messages of their own, everything else has its turn in between, and the SDK
 * gets the same reply as before.
 */
export const ROOMS_PER_PART = 50;
const ROOMS_PART = "rooms_part";

type RoomMaps = Record<string, Record<string, unknown>>;
type RoomEntry = [kind: string, roomId: string, room: unknown];

export interface StoreMessage {
  command?: string;
  /** Number of the command this answers. */
  seq?: number;
  result?: unknown;
  /** Chats of the reply that follows. */
  rooms?: RoomEntry[];
}

const roomsOf = (message: StoreMessage): RoomMaps | undefined =>
  (message.result as { roomsData?: RoomMaps } | null | undefined)?.roomsData;

/** In the worker: the messages to send for one reply of the store. */
export function splitReply(reply: StoreMessage): StoreMessage[] {
  const maps = roomsOf(reply) ?? {};
  const rooms = Object.entries(maps).flatMap(([kind, byId]) =>
    Object.entries(byId).map(([roomId, room]): RoomEntry => [kind, roomId, room]));
  if (rooms.length <= ROOMS_PER_PART) return [reply];

  const messages: StoreMessage[] = [];
  for (let i = 0; i < rooms.length; i += ROOMS_PER_PART) {
    messages.push({ command: ROOMS_PART, seq: reply.seq, rooms: rooms.slice(i, i + ROOMS_PER_PART) });
  }
  const roomsData: RoomMaps = {};
  for (const kind of Object.keys(maps)) roomsData[kind] = {};
  messages.push({ ...reply, result: { ...(reply.result as object), roomsData } });
  return messages;
}

/** On the page: puts every reply together again. */
export class ReplyJoiner {
  private rooms: RoomEntry[] = [];

  /** False: a part, its reply is still to come. True: complete, pass it on. */
  take(message: StoreMessage): boolean {
    if (message.command === ROOMS_PART) {
      for (const entry of message.rooms ?? []) this.rooms.push(entry);
      return false;
    }
    const maps = roomsOf(message);
    if (maps) {
      for (const [kind, roomId, room] of this.rooms) maps[kind][roomId] = room;
      this.rooms = [];
    }
    return true;
  }
}
