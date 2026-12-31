import { hexEncode } from "@/shared/lib/matrix/functions";
import type { ChatRoom } from "../model/types";

/** The user's one-to-one chat with somebody else (Bastyon address), if they have one. */
export function findPersonalRoom(rooms: ChatRoom[], address: string): ChatRoom | undefined {
  const member = hexEncode(address).toLowerCase();
  return rooms.find((room) => !room.isGroup && room.membership !== "invite"
    && (room.members.includes(member) || room.invitedMembers?.includes(member)));
}
