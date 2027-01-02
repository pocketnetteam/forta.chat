import { MessageType, type ChatRoom } from "@/entities/chat";

/** Does the row carry the check marks (or the clock) of the room's last message?
 *  Of my own only, and as in the open chat not of a system line or a deleted one. */
export function showsMessageStatus(room: ChatRoom, myAddress: string | null): boolean {
  const last = room.lastMessage;
  return !!last && last.senderId === myAddress && last.type !== MessageType.system
    && last.content !== "" && !last.deleted && last.content !== "🚫 Message deleted";
}
