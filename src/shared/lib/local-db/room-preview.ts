import Dexie from "dexie";
import { MessageType } from "@/entities/chat/model/types";
import type { ChatDatabase, LocalMessage, LocalRoom } from "./schema";

/**
 * The entry of a room in the chat list is a copy of one message, kept on the
 * room row so that the list needs no message rows. Every change of the message
 * has to reach the copy, so the copy must know which message it shows. Dates do
 * not tell: a message sent from here carries the phone's time in its row, while
 * the list moves on to the time at which the server got it. The client ID does.
 */

/** The list recognises it by content and shows it in the user's language. */
export const DELETED_PREVIEW = "🚫 Message deleted";

const MAX_PREVIEW_LENGTH = 200;

/** Sent from this device: such a row keeps the client ID it was created with. */
export function isSentHere(row: { clientId?: string }): boolean {
  return !!row.clientId && !row.clientId.startsWith("srv_");
}

/** Does the list show this message as the last one of the room? */
export function showsMessage(
  room: LocalRoom | undefined, row: Pick<LocalMessage, "clientId" | "eventId" | "timestamp">,
): boolean {
  if (!room) return false;
  if (row.eventId && room.lastMessageEventId === row.eventId) return true;
  if (room.lastMessageClientId) return room.lastMessageClientId === row.clientId;
  // Older builds left nothing but the date.
  return room.lastMessageRowTs === undefined && isSentHere(row) && room.lastMessageTimestamp === row.timestamp;
}

/** The list sorts by the server's time, as soon as it is known. */
export function listDate(row: LocalMessage): number {
  return row.serverTs ?? row.timestamp;
}

/**
 * The later of two messages is the one that was written later, as in the open
 * chat: what others wrote while a message of mine waited for the network comes
 * after it, although the server got mine last. The phone's time tells when it was
 * written, unless the server had it before that: then the clock is ahead.
 */
export function writtenAt(row: Pick<LocalMessage, "timestamp" | "serverTs">): number {
  return Math.min(row.timestamp, row.serverTs ?? row.timestamp);
}

/** The same of the message that the list shows. */
export function shownWrittenAt(room: LocalRoom): number {
  return Math.min(room.lastMessageRowTs ?? Infinity, room.lastMessageTimestamp ?? 0);
}

/** The list words these itself, by type: see useFormatPreview. */
function previewText({ type, content, fileInfo }: LocalMessage): string {
  switch (type) {
    case MessageType.image: return "[photo]";
    case MessageType.video: return "[video]";
    case MessageType.audio: return "[voice message]";
    case MessageType.videoCircle: return "[video message]";
    case MessageType.file: return fileInfo?.name || "[file]";
    case MessageType.poll: return "[poll]";
    // The amount of a legacy JSON transfer is unverified — never show it.
    case MessageType.transfer: return "[transfer] PKOIN";
    default: return content;
  }
}

/** What the list shows of a stored message, except for its date in the list and the reactions on it. */
export function roomPreviewOf(row: LocalMessage): Partial<LocalRoom> {
  const isDeleted = !!row.deleted || row.softDeleted;
  const isUndecrypted = row.decryptionStatus === "pending" || row.decryptionStatus === "failed";
  return {
    lastMessagePreview: isDeleted ? DELETED_PREVIEW : previewText(row).slice(0, MAX_PREVIEW_LENGTH) || "[message]",
    lastMessageSenderId: row.senderId,
    lastMessageType: row.type,
    lastMessageEventId: row.eventId ?? undefined,
    lastMessageClientId: isSentHere(row) ? row.clientId : undefined,
    lastMessageRowTs: row.timestamp,
    lastMessageLocalStatus: row.status,
    lastMessageDecryptionStatus: isUndecrypted && !isDeleted ? row.decryptionStatus as "pending" | "failed" : undefined,
    lastMessageCallInfo: isDeleted ? undefined : row.callInfo,
    lastMessageSystemMeta: isDeleted ? undefined : row.systemMeta,
  };
}

const NO_PREVIEW: Partial<LocalRoom> = {
  lastMessagePreview: undefined,
  lastMessageTimestamp: undefined,
  lastMessageSenderId: undefined,
  lastMessageType: undefined,
  lastMessageEventId: undefined,
  lastMessageClientId: undefined,
  lastMessageRowTs: undefined,
  lastMessageLocalStatus: undefined,
  lastMessageDecryptionStatus: undefined,
  lastMessageCallInfo: undefined,
  lastMessageSystemMeta: undefined,
  lastMessageReaction: null,
};

/** Make this message the last one in the list, whatever is there now. */
async function showInList(db: ChatDatabase, row: LocalMessage): Promise<void> {
  await db.rooms.update(row.roomId, {
    ...roomPreviewOf(row), lastMessageTimestamp: listDate(row), lastMessageReaction: null,
  });
}

/** The last message of the chat, if it was written after `since`. */
async function lastMessage(
  db: ChatDatabase, room: LocalRoom, since: number, isWanted: (row: LocalMessage) => boolean = () => true,
): Promise<LocalMessage | undefined> {
  let last: LocalMessage | undefined;
  await db.messages.where("[roomId+timestamp]")
    .between([room.id, Math.max(since, room.clearedAtTs ?? 0)], [room.id, Dexie.maxKey], false, true).reverse()
    // None was written after the date of its row: what comes now is older.
    .until((row) => !!last && row.timestamp <= writtenAt(last))
    // Not a deleted one, or a cancelled upload that waits for its cleanup.
    .filter((row) => !row.softDeleted && !row.deleted && row.status !== "cancelled" && isWanted(row))
    .each((row) => {
      if (writtenAt(row) > (last ? writtenAt(last) : since)) last = row;
    });
  return last;
}

/** The message the list shows is gone from the chat: the newest one that is left
 *  takes its place. With none left the list says that there are no messages. */
export async function showNewestInList(db: ChatDatabase, roomId: string): Promise<void> {
  const room = await db.rooms.get(roomId);
  const newest = room && await lastMessage(db, room, 0);
  if (newest) await showInList(db, newest);
  else await db.rooms.update(roomId, NO_PREVIEW);
}

/** Show what I have written after `since`, if there is anything. */
export async function showMineSince(db: ChatDatabase, room: LocalRoom, since: number): Promise<void> {
  const mine = await lastMessage(db, room, since, isSentHere);
  if (mine) await showInList(db, mine);
}

/**
 * Carry a change of a stored message to the list, if it is shown there. Part of
 * the transaction that made the change: a kill in between would part the two.
 *
 * @param serverTs - when the server got the message, once that is known. The
 *   list sorts by it: the phone's clock can be minutes ahead or behind.
 */
export async function syncRoomPreview(db: ChatDatabase, localId: number, serverTs?: number): Promise<void> {
  const row = await db.messages.get(localId);
  const room = row && await db.rooms.get(row.roomId);
  if (!row || !room || !showsMessage(room, row)) return;
  if (serverTs === undefined) {
    await db.rooms.update(room.id, roomPreviewOf(row));
    return;
  }
  if (serverTs < (room.lastMessageTimestamp ?? 0)) {
    // The phone is ahead: by its time, newer messages of others looked older.
    const newer = await lastMessage(db, room, serverTs, (other) => !isSentHere(other));
    if (newer) {
      await showInList(db, newer);
      return;
    }
  }
  await db.rooms.update(room.id, { ...roomPreviewOf(row), lastMessageTimestamp: serverTs });
}

/** A minimal row for a room the list has not stored yet. The next refresh fills in the rest. */
export function placeholderRoom(roomId: string): LocalRoom {
  return {
    id: roomId,
    name: roomId,
    avatar: "",
    isGroup: false,
    members: [],
    membership: "join",
    unreadCount: 0,
    topic: "",
    updatedAt: Date.now(),
    syncedAt: 0,
    hasMoreHistory: true,
    lastReadInboundTs: 0,
    lastReadOutboundTs: 0,
    lastMessageReaction: null,
    isDeleted: false,
    deletedAt: null,
    deleteReason: null,
  };
}
