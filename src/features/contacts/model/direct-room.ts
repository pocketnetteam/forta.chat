import { useChatStore } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import { useUserStore } from "@/entities/user";
import { MATRIX_SERVER } from "@/shared/config";
import { getmatrixid, hexEncode, tetatetid } from "@/shared/lib/matrix/functions";

/**
 * The private chat of two people, found and created by the exact account.
 *
 * Every such chat has an alias made from both addresses (`tetatetid`), and older
 * clients find it by that. The alias proves nothing: only the first seven
 * characters of an address count in it, so an address made to look like another
 * one shares it, and anybody can compute it and put a room of his own there.
 * Whose chat it is, is decided by who is in it.
 */

const ALIAS_RE = /^#[a-f0-9]{56}(:|$)/;
const MAX_ALIAS_VERSIONS = 100;
const ALL_ROOMS_MS = 60_000;

/** What matters of a room here, from the SDK or straight from the server. */
interface RoomView {
  name: string;
  alias: string;
  joinRule: string;
  /** Matrix ID → membership. */
  members: Map<string, string>;
}

interface SdkRoom {
  roomId: string;
  name?: string;
  selfMembership?: string;
  getMyMembership?: () => string;
  getCanonicalAlias?: () => string | null;
  getJoinRule?: () => string;
  getMembers?: () => { userId: string; membership?: string }[];
  getLastActiveTimestamp?: () => number;
  currentState?: { getStateEvents?: (type: string) => unknown[] };
}

export interface DirectRoom {
  roomId: string;
  /** "join", or "invite" when they have invited me. */
  mine: string;
  /** "join", "invite" (not answered yet) or "leave". */
  theirs: string;
}

interface Pair {
  myId: string;
  theirId: string;
  alias: (version: number) => string | null;
}

/** Null when not signed in to the chat server, and for one's own address. */
function pairWith(address: string): Pair | null {
  const myId = getMatrixClientService().getUserId();
  if (!myId) return null;
  const mine = getmatrixid(myId);
  const theirs = hexEncode(address).toLowerCase();
  if (mine === theirs) return null;
  return {
    myId,
    theirId: `@${theirs}:${MATRIX_SERVER}`,
    alias: (version) => tetatetid(mine, theirs, version > 1 ? version : undefined),
  };
}

const sdkRooms = () => getMatrixClientService().getRooms() as SdkRoom[];
const myMembership = (room: SdkRoom) => room.selfMembership ?? room.getMyMembership?.() ?? "";

function viewOf(room: SdkRoom): RoomView {
  return {
    name: room.name ?? "",
    alias: room.getCanonicalAlias?.() ?? "",
    joinRule: room.getJoinRule?.() ?? "",
    members: new Map((room.getMembers?.() ?? []).map((m) => [m.userId, m.membership ?? ""])),
  };
}

/** The same from the server, for a room the SDK does not know yet. */
async function fetchView(roomId: string): Promise<RoomView> {
  const events = await getMatrixClientService().fetchRoomState(roomId);
  const text = (type: string, field: string) => {
    const value = events.find((e) => e.type === type)?.content[field];
    return typeof value === "string" ? value : "";
  };
  return {
    name: text("m.room.name", "name"),
    alias: text("m.room.canonical_alias", "alias"),
    joinRule: text("m.room.join_rules", "join_rule"),
    members: new Map(events.filter((e) => e.type === "m.room.member")
      .map((e) => [e.state_key, String(e.content.membership ?? "")])),
  };
}

/** A private chat of exactly these two: nobody else is in it or invited. */
function isChatOf(pair: Pair, room: RoomView): boolean {
  if (room.joinRule === "public" || !room.members.has(pair.theirId)) return false;
  if (!ALIAS_RE.test(room.name) && !ALIAS_RE.test(room.alias)) return false;
  return Array.from(room.members).every(([id, membership]) =>
    id === pair.myId || id === pair.theirId || (membership !== "join" && membership !== "invite"));
}

/** Best first: they are there, they are invited, they invited me, they have left. */
function rank({ mine, theirs }: DirectRoom): number {
  if (mine === "invite") return 2;
  return theirs === "join" ? 0 : theirs === "invite" ? 1 : 3;
}

/** The private chats with this account that are known by now, the one to use first. */
export function findDirectRooms(address: string): DirectRoom[] {
  const pair = pairWith(address);
  if (!pair) return [];
  const lastActive = new Map<string, number>();
  const found: DirectRoom[] = [];
  for (const room of sdkRooms()) {
    const mine = myMembership(room);
    if (mine !== "join" && mine !== "invite") continue;
    const view = viewOf(room);
    if (!isChatOf(pair, view)) continue;
    const theirs = view.members.get(pair.theirId)!;
    if (mine === "invite" && theirs !== "join") continue; // nobody is there any more
    lastActive.set(room.roomId, room.getLastActiveTimestamp?.() ?? 0);
    found.push({ roomId: room.roomId, mine, theirs });
  }
  return found.sort((a, b) => rank(a) - rank(b) || lastActive.get(b.roomId)! - lastActive.get(a.roomId)!);
}

/** The same when it matters that none is missing: after a start the SDK gets its
 *  chats bit by bit. A chat they are in is good whatever else there is. */
export async function waitForDirectRooms(address: string): Promise<DirectRoom[]> {
  const deadline = Date.now() + ALL_ROOMS_MS;
  let rooms = findDirectRooms(address);
  while (!getMatrixClientService().hasAllRooms() && (!rooms[0] || rank(rooms[0]) > 0) && Date.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    rooms = findDirectRooms(address);
  }
  return rooms;
}

/** Show a chat in the list before /sync brings it. One that is there stays as it
 *  is, in its place. */
export function putOnList(roomId: string, address: string): void {
  const pair = pairWith(address);
  const chatStore = useChatStore();
  if (!pair || chatStore.rooms.some((room) => room.id === roomId)) return;
  chatStore.addRoom({
    id: roomId,
    name: useUserStore().getUser(address)?.name || address,
    avatar: `__pocketnet__:${address}`,
    unreadCount: 0,
    members: [getmatrixid(pair.myId), getmatrixid(pair.theirId)],
    isGroup: false,
    updatedAt: Date.now(),
  });
}

/** Best-effort: without it the chat can still be read. */
export async function inviteAgain(roomId: string, address: string): Promise<void> {
  const pair = pairWith(address);
  if (!pair) return;
  try {
    await getMatrixClientService().invite(roomId, pair.theirId);
  } catch (e) {
    console.warn("[direct-room] could not invite them again:", roomId, e);
  }
}

function isAliasInUse(e: unknown): boolean {
  const error = e as { errcode?: string; data?: { errcode?: string } } | null;
  return (error?.errcode ?? error?.data?.errcode) === "M_ROOM_IN_USE";
}

/** Null when the alias is taken; any other failure is thrown. */
async function createUnder(alias: string, theirId: string): Promise<string | null> {
  const matrix = getMatrixClientService();
  let roomId: string;
  try {
    ({ room_id: roomId } = await matrix.createRoom({
      room_alias_name: alias,
      visibility: "private",
      invite: [theirId],
      name: "#" + alias,
      initial_state: [{ type: "m.set.encrypted", state_key: "", content: { encrypted: true } }],
    }));
  } catch (e) {
    if (isAliasInUse(e)) return null;
    throw e;
  }
  // The same rights for both, best-effort: the room may not have arrived yet.
  const room = matrix.getRoom(roomId) as SdkRoom | null;
  const levels = room?.currentState?.getStateEvents?.("m.room.power_levels");
  if (levels?.length) await matrix.setPowerLevel(roomId, theirId, 100, levels[0]);
  return roomId;
}

/** Enter the room that has the alias, if it still lets us in. Our chat with them
 *  may be there although this device does not know it. Anything else — a public
 *  room under this alias is a trap — is left again at once. */
async function rejoinUnder(alias: string, pair: Pair): Promise<string | null> {
  const matrix = getMatrixClientService();
  let roomId: string | undefined;
  try {
    const joined = await matrix.joinRoom(`#${alias}:${MATRIX_SERVER}`) as { roomId?: string; room_id?: string } | null;
    roomId = joined?.roomId ?? joined?.room_id;
  } catch {
    return null; // nobody is there any more, or it is not for us
  }
  if (!roomId) return null;
  if (isChatOf(pair, await fetchView(roomId))) return roomId;
  console.warn("[direct-room] another room has the alias of this chat, left it:", roomId);
  await matrix.leaveRoom(roomId).catch(() => undefined);
  return null;
}

/**
 * Make a new private chat and invite them. The alias may be taken: by an old chat
 * nobody uses (it is freed, or entered again if `canRejoin`), by a chat with
 * somebody whose address looks alike, or by a stranger. Then the next version of
 * the alias is used, as the older clients do.
 */
export async function createDirectRoom(address: string, { canRejoin = true } = {}): Promise<string | null> {
  const pair = pairWith(address);
  if (!pair) return null;
  const matrix = getMatrixClientService();
  // Freeing the alias of a chat that is only not loaded yet would lose it.
  if (!canRejoin && !(matrix.isChatsReady() && matrix.hasAllRooms())) throw new Error("not all chats are known yet");
  for (let version = 1; version <= MAX_ALIAS_VERSIONS; version++) {
    const alias = pair.alias(version);
    if (!alias) return null;
    // A chat of ours that is not the one wanted: its alias stays.
    const isOurs = sdkRooms().some((room) => ["join", "invite"].includes(myMembership(room))
      && (room.name === "#" + alias || (room.getCanonicalAlias?.() ?? "").startsWith(`#${alias}:`)));
    if (isOurs) continue;

    const roomId = await createUnder(alias, pair.theirId)
      ?? (canRejoin ? await rejoinUnder(alias, pair) : null)
      ?? (await matrix.deleteAlias(`#${alias}:${MATRIX_SERVER}`) ? await createUnder(alias, pair.theirId) : null);
    if (roomId) return roomId;
    console.info("[direct-room] alias version %d is in use, trying the next", version);
  }
  console.error("[direct-room] no free alias left");
  return null;
}
