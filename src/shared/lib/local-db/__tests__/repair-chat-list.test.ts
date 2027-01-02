import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { ChatDatabase, type LocalMessage, type LocalRoom } from "../schema";
import { EventWriter } from "../event-writer";
import { localToMessage } from "../mappers";
import { MessageRepository } from "../message-repository";
import { repairChatList } from "../repair-chat-list";
import { RoomRepository } from "../room-repository";
import { UserRepository } from "../user-repository";
import { buildLastMessage } from "@/entities/chat/lib/last-message-builder";
import { MessageType } from "@/entities/chat/model/types";
import { openChatFirst } from "@/shared/lib/open-chat-first";

const ME = "me";
const ROOM = "!room:s";
const SENT = Date.UTC(2026, 11, 31, 12);
/** The list went on to the time at which the message reached the server. */
const MOVED = SENT + 400;

/** Builds before `lastMessageClientId` and `lastMessageRowTs` stored rooms like this. */
const oldRoom = (extra: Partial<LocalRoom> = {}): LocalRoom => ({
  id: ROOM, name: "Room", isGroup: true, members: [], membership: "join", unreadCount: 0, topic: "",
  updatedAt: MOVED, syncedAt: 0, hasMoreHistory: true, lastReadInboundTs: 0, lastReadOutboundTs: 0,
  isDeleted: false, deletedAt: null, deleteReason: null, lastMessageReaction: null,
  lastMessagePreview: "hello", lastMessageSenderId: ME, lastMessageType: MessageType.text, lastMessageTimestamp: MOVED,
  // Of the message before: it was replaced only when the entry was confirmed.
  lastMessageEventId: "$earlier", lastMessageLocalStatus: "pending", ...extra,
});
const row = (extra: Partial<LocalMessage> = {}): LocalMessage => ({
  eventId: "$sent", clientId: "c1", roomId: ROOM, senderId: ME, content: "hello", timestamp: SENT,
  type: MessageType.text, status: "synced", version: 1, softDeleted: false, ...extra,
});
const earlier = row({ eventId: "$earlier", clientId: "srv_$earlier", senderId: "peer", content: "earlier", timestamp: SENT - 60_000 });

describe("chat list after an update: entries an older build left behind", () => {
  let db: ChatDatabase;
  let messages: MessageRepository;
  let rooms: RoomRepository;

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    db = new ChatDatabase(`repair-${Math.random()}`);
    messages = new MessageRepository(db);
    rooms = new RoomRepository(db);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete();
  });

  const start = async () => repairChatList(db, await rooms.getAllRooms(), ME);
  const entry = async () => {
    const message = buildLastMessage((await rooms.getRoom(ROOM))!);
    return message && `${message.content} (${message.status})`;
  };
  const bubble = async () => {
    const message = localToMessage((await messages.getMessages(ROOM)).at(-1)!, (await rooms.getRoom(ROOM))!.lastReadOutboundTs, ME);
    return `${message.content} (${message.status})`;
  };
  /** Every write to the two tables from here on. */
  const countWrites = () => {
    const writes: string[] = [];
    for (const table of [db.rooms, db.messages] as const) {
      table.hook("creating", () => { writes.push(`${table.name} creating`); });
      table.hook("updating", () => { writes.push(`${table.name} updating`); });
      table.hook("deleting", () => { writes.push(`${table.name} deleting`); });
    }
    return writes;
  };

  it.each<[string, Partial<LocalRoom>, LocalMessage[], string | undefined]>([
    ["sent, but the clock stayed", {}, [earlier, row()], "hello (sent)"],
    ["failed, but still shown as on its way", {}, [earlier, row({ eventId: null, status: "failed" })], "hello (failed)"],
    ["failed, but shown as sent", { lastMessageEventId: `~${ROOM}:c1`, lastMessageLocalStatus: "synced" },
      [row({ eventId: null, status: "failed" })], "hello (failed)"],
    ["an answer that inherited the clock", { lastMessageSenderId: "peer", lastMessagePreview: "hi", lastMessageEventId: "$answer" },
      [earlier, row(), row({ eventId: "$answer", clientId: "srv_$answer", senderId: "peer", content: "hi", timestamp: MOVED })], "hi (sent)"],
    ["a push message that inherited it, not stored yet", { lastMessageSenderId: "peer", lastMessagePreview: "New message", lastMessageEventId: "$new" },
      [earlier, row()], "New message (sent)"],
    ["a message both sides have read", { lastMessageEventId: "$sent", lastMessageLocalStatus: "synced", lastReadOutboundTs: SENT }, [earlier, row()], "hello (read)"],
    ["a message nobody has read", { lastMessageEventId: "$sent", lastMessageLocalStatus: "synced", lastReadOutboundTs: SENT - 1 }, [earlier, row()], "hello (sent)"],
  ])("%s", async (_name, stored, rows, expected) => {
    await db.rooms.add(oldRoom(stored));
    await db.messages.bulkAdd(rows);
    await start();
    expect(await entry()).toBe(expected);
    // Nothing moves: the date sorts the list.
    expect(await rooms.getRoom(ROOM)).toMatchObject({ lastMessageTimestamp: MOVED, updatedAt: MOVED });

    const writes = countWrites();
    await start();
    expect(writes).toEqual([]);
  });

  // Its text does not tell which message an entry shows: the newest one, then.
  it.each<[string, Partial<LocalRoom>, Partial<LocalMessage>, string]>([
    ["was written over before it was sent", {}, { eventId: null, status: "pending", content: "hello again" }, "hello again (sending)"],
    ["got the text of the one before, which was edited meanwhile", { lastMessagePreview: "corrected" }, {}, "hello (sent)"],
    ["is a video circle, which had no text", { lastMessagePreview: "", lastMessageType: MessageType.videoCircle },
      { type: MessageType.videoCircle, content: "" }, "[video message] (sent)"],
  ])("a message that %s", async (_name, stored, sent, expected) => {
    await db.rooms.add(oldRoom(stored));
    await db.messages.bulkAdd([earlier, row(sent)]);
    await start();
    expect(await entry()).toBe(expected);
    expect(await rooms.getRoom(ROOM)).toMatchObject({ lastMessageTimestamp: SENT, lastMessageClientId: "c1" });
  });

  it("a message that was taken back gives way to the one before it", async () => {
    await db.rooms.add(oldRoom());
    await db.messages.bulkAdd([earlier]);
    await start();
    expect(await entry()).toBe("earlier (sent)");
    expect((await rooms.getRoom(ROOM))!.lastMessageTimestamp).toBe(earlier.timestamp);
  });

  it("and to nothing where it was the only one, also when the history before it was cleared", async () => {
    await db.rooms.bulkAdd([oldRoom({ clearedAtTs: SENT - 1 }), oldRoom({ id: "!empty:s" })]);
    await db.messages.bulkAdd([earlier, row({ clientId: "c0", timestamp: SENT - 5000 })]);
    await start();
    expect(await entry()).toBeUndefined();
    expect(buildLastMessage((await rooms.getRoom("!empty:s"))!)).toBeUndefined();
  });

  it("the newest of several messages with the same text is meant", async () => {
    await db.rooms.add(oldRoom());
    await db.messages.bulkAdd([row({ eventId: null, clientId: "c0", timestamp: SENT - 5000, status: "failed" }), row()]);
    await start();
    expect(await entry()).toBe("hello (sent)");
    expect((await rooms.getRoom(ROOM))!.lastMessageClientId).toBe("c1");
  });

  it("a message far back is not searched for: the newest one is shown", async () => {
    await db.rooms.add(oldRoom());
    await db.messages.bulkAdd([row(), ...Array.from({ length: 20 }, (_, i) =>
      row({ eventId: `$${i}`, clientId: `srv_$${i}`, senderId: "peer", content: `later ${i}`, timestamp: MOVED + i }))]);
    await start();
    expect(await entry()).toBe("later 19 (sent)");
  });

  it("an entry that names its message takes the state of that one", async () => {
    await db.rooms.add(oldRoom({ lastMessageClientId: "c1", lastMessagePreview: "at five" }));
    await db.messages.bulkAdd([row({ clientId: "c0", content: "at five", timestamp: SENT - 5000 }), row({ content: "at six" })]);
    await start();
    expect(await entry()).toBe("at six (sent)");
  });

  it.each([["$earlier", false], ["$sent", true]])("a reaction to %s stays with the message: %s", async (lastMessageEventId, stays) => {
    const lastMessageReaction = { emoji: "👍", senderAddress: "peer", timestamp: MOVED };
    await db.rooms.add(oldRoom({ lastMessageEventId, lastMessageReaction }));
    await db.messages.bulkAdd([earlier, row()]);
    await start();
    expect((await rooms.getRoom(ROOM))!.lastMessageReaction).toEqual(stays ? lastMessageReaction : null);
  });

  it.each<[string, Partial<LocalRoom>]>([
    ["has changed since the list read it", { lastMessageSenderId: "peer", lastMessagePreview: "hi", lastMessageEventId: "$answer",
      lastMessageLocalStatus: "synced", lastMessageRowTs: MOVED - 10 }],
    ["is a system line, which has no check marks", { lastMessageType: MessageType.system, lastMessageEventId: `~${ROOM}:s1`, lastMessageLocalStatus: "synced" }],
  ])("an entry that %s is left alone", async (_name, now) => {
    await db.rooms.add(oldRoom());
    await db.messages.bulkAdd([earlier, row()]);
    const before = await rooms.getAllRooms();
    await rooms.updateRoom(ROOM, now);
    const stored = await rooms.getRoom(ROOM);
    await repairChatList(db, before, ME);
    expect(await rooms.getRoom(ROOM)).toEqual(stored);
  });

  it("a chat the list stores for the first time has nothing to compare", async () => {
    await rooms.bulkSyncRooms([{
      id: ROOM, lastMessagePreview: "hello", lastMessageSenderId: ME, lastMessageType: MessageType.text, lastMessageEventId: "$sent",
      lastMessageTimestamp: SENT, lastMessageLocalStatus: "synced",
    }]);
    const read = vi.spyOn(db.rooms, "bulkGet");
    await start();
    expect(read).not.toHaveBeenCalled();
  });

  it("the SDK's copy of a message on its way, stored as a second message, goes; one without an original stays", async () => {
    await db.rooms.add(oldRoom({ lastMessageEventId: `~${ROOM}:c1`, lastMessageLocalStatus: "synced" }));
    const copy = (roomId: string, id: string, extra: Partial<LocalMessage> = {}) =>
      row({ roomId, eventId: `~${roomId}:${id}`, clientId: `srv_~${roomId}:${id}`, timestamp: MOVED, ...extra });
    // A poll is not sent through the outbox, and its copy is all there is of it.
    const poll = copy(ROOM, "p1", { type: MessageType.poll, content: "Tea?" });
    await db.messages.bulkAdd([earlier, row({ status: "pending", eventId: null }), copy(ROOM, "c1"), poll, copy("!other:s", "c1")]);
    await start();
    const ids = (await db.messages.toArray()).map((message) => message.eventId);
    expect(ids).toEqual(["$earlier", null, poll.eventId, "~!other:s:c1"]);
    expect(await entry()).toBe("hello (sending)");
    await messages.confirmSent("c1", "$sent", ROOM);
    expect(await entry()).toBe("hello (sent)");
  });

  it.each(["before", "after"])("a message the update found in the outbox, confirmed %s the repair", async (when) => {
    await db.rooms.add(oldRoom());
    await db.messages.bulkAdd([earlier, row({ eventId: null, status: "pending" })]);
    if (when === "after") {
      await start();
      expect(await entry()).toBe("hello (sending)");
    }
    await messages.confirmSent("c1", "$sent", ROOM);
    await start();
    expect(await entry()).toBe("hello (sent)");
    expect(await entry()).toBe(await bubble());
  });

  it("a message that is read only after the update gets its second check mark too", async () => {
    await db.rooms.add(oldRoom({ lastMessageEventId: "$sent", lastMessageLocalStatus: "synced" }));
    await db.messages.bulkAdd([earlier, row()]);
    await start();
    expect(await entry()).toBe("hello (sent)");
    const writer = new EventWriter(db, messages, rooms, new UserRepository(db));
    await writer.writeReceipt({ eventId: "$sent", readerAddress: "peer", roomId: ROOM, timestamp: SENT });
    expect(await entry()).toBe("hello (read)");
    expect(await entry()).toBe(await bubble());
  });

  describe("an account with many chats", () => {
    const TOTAL = 900;
    /** Every third chat ends with a message of mine, every 15th of these with a stuck clock. */
    const isMine = (i: number) => i % 3 === 0;
    const isStuck = (i: number) => i % 45 === 0;
    const isRead = (i: number) => i % 45 === 3;
    const id = (i: number) => `!${i}:s`;

    beforeEach(async () => {
      const numbers = Array.from({ length: TOTAL }, (_, i) => i);
      await db.rooms.bulkAdd(numbers.map((i) => oldRoom({
        id: id(i), lastMessageSenderId: isMine(i) ? ME : "peer", lastMessageEventId: isStuck(i) ? `$earlier${i}` : `$${i}`,
        lastMessageLocalStatus: isStuck(i) ? "pending" : "synced",
        lastMessageTimestamp: MOVED + i, lastReadOutboundTs: isRead(i) ? MOVED + i : 0,
      })));
      await db.messages.bulkAdd(numbers.map((i) => row({
        roomId: id(i), eventId: `$${i}`, clientId: isMine(i) ? `c${i}` : `srv_$${i}`, senderId: isMine(i) ? ME : "peer", timestamp: SENT + i,
      })));
    });

    it("the wrong clocks go first, others read and write in between, and the next start has nothing to do", async () => {
      const stored = await rooms.getAllRooms();
      const read = vi.spyOn(db.rooms, "bulkGet");
      const clocks = async () => (await rooms.getAllRooms()).filter((room) => room.lastMessageLocalStatus === "pending").length;
      expect(await clocks()).toBe(20);

      const started = Date.now();
      const repair = repairChatList(db, stored, ME);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { interval: 1 });
      expect(await clocks()).toBe(0);
      // Someone writes a message while the rest is looked at.
      const piecesBefore = read.mock.calls.length;
      await messages.createLocal({ roomId: id(6), senderId: ME, content: "now" });
      expect(read.mock.calls.length - piecesBefore).toBeLessThanOrEqual(2);
      await repair;

      // A third of the chats, 20 at a time with a pause; the others, and those with two check marks, are not even read.
      const pieces = (TOTAL / 3 - TOTAL / 45) / 20;
      expect(read).toHaveBeenCalledTimes(pieces);
      expect(Date.now() - started).toBeGreaterThan((pieces - 1) * 45);
      expect(Math.max(...read.mock.calls.map(([ids]) => ids.length))).toBe(20);
      expect(await rooms.getRoom(id(6))).toMatchObject({ lastMessagePreview: "now", lastMessageLocalStatus: "pending" });
      expect(await rooms.getRoom(id(9))).toMatchObject({ lastMessageRowTs: SENT + 9, lastMessageClientId: "c9", lastMessageTimestamp: MOVED + 9 });

      read.mockClear();
      const writes = countWrites();
      await repairChatList(db, await rooms.getAllRooms(), ME);
      expect(read).toHaveBeenCalledTimes(1); // the message on its way
      expect(writes).toEqual([]);
    });

    it("waits while a chat is being opened", async () => {
      const opening = Promise.withResolvers<void>();
      openChatFirst(opening.promise);
      const read = vi.spyOn(db.rooms, "bulkGet");
      const repair = repairChatList(db, (await rooms.getAllRooms()).slice(0, 4), ME);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(read).not.toHaveBeenCalled();
      opening.resolve();
      await repair;
      expect(read).toHaveBeenCalledTimes(1);
    });
  });
});
