import Dexie from "dexie";
import { MessageType } from "@/entities/chat/model/types";
import { afterOpenChat } from "@/shared/lib/open-chat-first";
import { isSentHere, roomPreviewOf, showNewestInList } from "./room-preview";
import type { ChatDatabase, LocalMessage, LocalMessageStatus, LocalRoom } from "./schema";

/**
 * Entries of the chat list that say something else than the open chat. Older
 * builds tied an entry to its message by the date alone: once a refresh of the
 * list had moved the date, the entry kept its clock for good, passed it on to the
 * next message, or never got the second check mark. A kill can still leave an
 * entry unconfirmed. The list has the rooms in memory at the start, so only the
 * few in question are read: see mayDiffer.
 */

/** Rooms per transaction. Whatever else needs the messages waits for one of these at most. */
const ROOMS_AT_ONCE = 20;
const PAUSE_MS = 50;
/** The list shows the newest message of a room, or nearly: the phone's clock dates
 *  what is sent from here, the server's the rest. */
const NEWEST = 20;

const UNCONFIRMED: ReadonlySet<LocalMessageStatus | undefined> = new Set(["pending", "syncing", "failed", "cancelled"]);

function isUnconfirmed(room: LocalRoom): boolean {
  return UNCONFIRMED.has(room.lastMessageLocalStatus);
}

/** Named after the SDK's own copy of a message, which nothing ever joins with the real one. */
function isEchoEntry(room: LocalRoom): boolean {
  return !!room.lastMessageEventId?.startsWith("~");
}

/** Without the date of its row the entry is of an older build, and compares the
 *  read mark with the date in the list, which is later. */
function lacksReadMark(room: LocalRoom, myAddress: string): boolean {
  return room.lastMessageRowTs === undefined && room.lastMessageSenderId === myAddress
    && room.lastMessageType !== MessageType.system
    && (room.lastReadOutboundTs ?? 0) < (room.lastMessageTimestamp ?? 0);
}

function mayDiffer(room: LocalRoom, myAddress: string): boolean {
  return !!room.lastMessageTimestamp && (isUnconfirmed(room) || lacksReadMark(room, myAddress));
}

/** Make the entries that may differ from their messages show the state of these.
 *  `rooms` as the list has just read them. */
export async function repairChatList(db: ChatDatabase, rooms: LocalRoom[], myAddress: string): Promise<void> {
  await dropEchoCopies(db);
  const ids = rooms.filter((room) => mayDiffer(room, myAddress))
    // A wrong clock is seen at once, and there are few of them.
    .sort((a, b) => Number(isUnconfirmed(b)) - Number(isUnconfirmed(a))
      || b.lastMessageTimestamp! - a.lastMessageTimestamp!)
    .map((room) => room.id);
  for (let i = 0; i < ids.length; i += ROOMS_AT_ONCE) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    await afterOpenChat();
    await db.transaction("rw", [db.messages, db.rooms], async () => {
      const current = await db.rooms.bulkGet(ids.slice(i, i + ROOMS_AT_ONCE));
      await Promise.all(current.map((room) => room && mayDiffer(room, myAddress) && repairEntry(db, room, myAddress)));
    });
  }
  if (ids.length > 0) console.info(`[local-db] ${ids.length} chat list entries compared with their messages`);
}

async function repairEntry(db: ChatDatabase, room: LocalRoom, myAddress: string): Promise<void> {
  if (room.lastMessageSenderId !== myAddress) {
    // What the server has sent has arrived there: the status is of my message before it.
    await db.rooms.update(room.id, { lastMessageLocalStatus: "synced", lastMessageRowTs: room.lastMessageTimestamp });
    return;
  }
  if (!isUnconfirmed(room) && !isEchoEntry(room)) {
    const row = room.lastMessageEventId
      ? await db.messages.where("eventId").equals(room.lastMessageEventId).first() : undefined;
    await db.rooms.update(room.id, {
      lastMessageRowTs: row?.timestamp ?? room.lastMessageTimestamp,
      lastMessageClientId: row && isSentHere(row) ? row.clientId : undefined,
    });
    return;
  }
  const row = await findShown(db, room, myAddress);
  if (!row) {
    await showNewestInList(db, room.id);
    return;
  }
  await db.rooms.update(room.id, {
    ...roomPreviewOf(row),
    lastMessageReaction: room.lastMessageEventId === row.eventId ? room.lastMessageReaction : null,
  });
}

/** The message of an entry. Its event ID does not tell: older builds left the one
 *  of the message before until the server had answered. */
async function findShown(db: ChatDatabase, room: LocalRoom, myAddress: string): Promise<LocalMessage | undefined> {
  let looked = 0;
  return db.messages.where("[roomId+timestamp]")
    .between([room.id, room.clearedAtTs ?? Dexie.minKey], [room.id, Dexie.maxKey], !room.clearedAtTs, true)
    .reverse().until(() => ++looked > NEWEST)
    .filter((row) => room.lastMessageClientId
      ? row.clientId === room.lastMessageClientId
      : row.senderId === myAddress && row.type === room.lastMessageType
        && roomPreviewOf(row).lastMessagePreview === room.lastMessagePreview)
    .first();
}

/** Older builds stored the SDK's copy of a message on its way, `~<room>:<client ID>`,
 *  as a message of its own when the history of the chat was loaded: a second bubble. */
async function dropEchoCopies(db: ChatDatabase): Promise<void> {
  for (const copy of await db.messages.where("eventId").startsWith("~").toArray()) {
    const clientId = copy.eventId!.slice(`~${copy.roomId}:`.length);
    const original = await db.messages.where("clientId").equals(clientId).first();
    if (original?.roomId === copy.roomId) await db.messages.delete(copy.localId!);
  }
}
