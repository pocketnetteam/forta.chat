import Dexie from "dexie";
import { useAuthStore } from "@/entities/auth";
import { MessageType, useChatStore } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import { createDirectRoom, putOnList, waitForDirectRooms } from "@/features/contacts/model/direct-room";
import {
  buildPairingRequest, forgetPairingRequest, hasAskedForPairing, isPairingTemplate, PAIRING_LINE_CONTENT, PAIRING_REQUEST_TEMPLATE,
  pairingRequestRooms, rememberPairingRequest, type PairingAnswer,
} from "@/shared/lib/bastywin-pair";
import { isAbsentChat } from "@/shared/lib/hidden-chats";
import { getChatDb } from "@/shared/lib/local-db";
import type { LocalMessage } from "@/shared/lib/local-db/schema";
import { hexEncode } from "@/shared/lib/matrix/functions";

/** The private chat in which a computer is asked for a connection. */

/** After a refusal the computer leaves a chat it entered only for this, at once. */
const LEAVES_WITHIN_MS = 3_000;
const LOOK_AGAIN_MS = 250;
const NEWEST_ROWS = 50;
const HISTORY_PAGE = 50;

/** One question to the computer. */
export interface PairingRequest {
  roomId: string;
  computer: string;
  clientId: string;
  /** Answers to earlier questions. */
  knownAnswers: ReadonlySet<string>;
  /** When the server got it, looked up once the first answer is there. */
  askedAt?: number;
}

export interface PairingProgress {
  /** The text with the code: in the outbox, with the server, given up by the
   *  outbox, or taken out of it because its time was over. */
  request: "waiting" | "sent" | "failed" | "gone";
  waitsForKeys: boolean;
  answer: { answer: PairingAnswer; sentence: string } | null;
  computer: "invited" | "here" | "gone";
}

const rowsOf = (roomId: string) => getChatDb().db.messages
  .where("[roomId+timestamp]").between([roomId, Dexie.minKey], [roomId, Dexie.maxKey]);

const answerOf = (row: LocalMessage) => row.systemMeta?.extra?.answer as PairingAnswer | undefined;

/** A line of a connection that did not come about, or of the chat's making. */
const isNothing = (row: LocalMessage) =>
  row.type === MessageType.system && !row.callInfo && answerOf(row) !== "ok";

interface SdkRoom {
  getMembers?: () => { userId: string; membership?: string }[];
  getLiveTimeline?: () => { getEvents: () => { event: RawEvent }[] };
}
interface RawEvent { event_id?: string; type?: string; state_key?: string }

const sdkRoom = (roomId: string) => getMatrixClientService().getRoom(roomId) as SdkRoom | null;

/** Everybody in the chat but this account, also who has left: one, the computer. */
const othersIn = (roomId: string) =>
  (sdkRoom(roomId)?.getMembers?.() ?? []).filter((m) => !getMatrixClientService().isMe(m.userId));

const placeOf = (membership: string | undefined): PairingProgress["computer"] =>
  membership === "join" ? "here" : membership === "invite" ? "invited" : "gone";

/** Null while the SDK does not know the chat yet. */
export function whereIsComputer(roomId: string, computer: string): PairingProgress["computer"] | null {
  const id = getMatrixClientService().matrixId(hexEncode(computer).toLowerCase());
  const member = othersIn(roomId).find((m) => m.userId === id);
  return member ? placeOf(member.membership) : null;
}

/** Whether the computer is about to leave after a refusal. When it stays, the chat
 *  is one it uses. */
async function isLeaving(roomId: string, computer: string): Promise<boolean> {
  const rows = await rowsOf(roomId).reverse().limit(NEWEST_ROWS).toArray();
  if (!rows.some(answerOf) || !rows.every(isNothing)) return false;
  for (let waited = 0; waited < LEAVES_WITHIN_MS; waited += LOOK_AGAIN_MS) {
    if (whereIsComputer(roomId, computer) !== "here") return true;
    await new Promise((resolve) => { setTimeout(resolve, LOOK_AGAIN_MS); });
  }
  return false;
}

/** The chat to ask in: one the computer is in, or will enter as soon as it shows a
 *  code because an invitation waits there; else a new one. */
export async function openPairingChat(computer: string): Promise<string> {
  for (const { roomId, mine, theirs } of await waitForDirectRooms(computer)) {
    if (isAbsentChat(roomId)) continue; // "Open chat" would lead nowhere, and tell about it
    // In the chat of an earlier attempt it would read the old code first, and refuse
    // that. Such an invitation is withdrawn instead, see removeUnusedPairingChats.
    const isWaiting = theirs === "invite" && !hasAskedForPairing(roomId);
    if (theirs !== "join" && !isWaiting) continue;
    if (mine === "invite") await useChatStore().acceptInvite(roomId);
    else if (theirs === "join" && await isLeaving(roomId, computer)) continue;
    return roomId;
  }
  const roomId = await createDirectRoom(computer, { canRejoin: false });
  if (!roomId) throw new Error("no private chat with the computer");
  // Known as a chat for this before anything is sent, so that it does not stay behind.
  rememberPairingRequest(roomId);
  putOnList(roomId, computer);
  return roomId;
}

/** Hand the code to the outbox. It goes out encrypted or not at all, and not after
 *  `expiresAt`; the chat shows a line without it. */
export async function askComputer(roomId: string, computer: string, code: string, expiresAt: number): Promise<PairingRequest> {
  const { db, messages, syncEngine } = getChatDb();
  const me = useAuthStore().address ?? "";
  const earlier = await rowsOf(roomId).reverse().limit(NEWEST_ROWS).toArray();
  rememberPairingRequest(roomId);
  const { clientId } = await db.transaction("rw", [db.messages, db.rooms, db.pendingOps], async () => {
    const row = await messages.createLocal({
      roomId, senderId: me, content: PAIRING_LINE_CONTENT, type: MessageType.system,
      systemMeta: { template: PAIRING_REQUEST_TEMPLATE, senderAddr: me },
    });
    await syncEngine.enqueue("send_message", roomId,
      { content: buildPairingRequest(code), expiresAt, encryptedOnly: true }, row.clientId);
    return row;
  });
  const knownAnswers = new Set(earlier.filter(answerOf).map((row) => row.eventId ?? ""));
  return { roomId, computer, clientId, knownAnswers };
}

/** Take the question back. False when it is with the server already. */
export function takeBackRequest(request: PairingRequest): Promise<boolean> {
  return getChatDb().eventWriter.deleteUnsentMessage(request.clientId, true);
}

/** Send a question the outbox gave up once more, the same one. */
export async function repeatRequest(request: PairingRequest): Promise<void> {
  const { db, syncEngine } = getChatDb();
  const op = await db.pendingOps.where("clientId").equals(request.clientId).first();
  if (op?.status === "failed") await syncEngine.retryOperation(op.id!);
}

/** The computer's answer to this very question: an older one can still arrive
 *  with the history of the chat. */
async function findAnswer(request: PairingRequest, sent: LocalMessage): Promise<PairingProgress["answer"]> {
  const rows = await rowsOf(request.roomId).reverse().limit(NEWEST_ROWS).toArray();
  const answers = rows.filter((row) => row.senderId === request.computer && answerOf(row)
    && !request.knownAnswers.has(row.eventId ?? ""));
  if (answers.length === 0) return null;
  // Both times are the server's: the clock of the phone may be wrong.
  request.askedAt ??= (await getMatrixClientService().fetchRoomEvent(request.roomId, sent.eventId!))
    ?.origin_server_ts as number | undefined;
  const row = answers.find((answer) => answer.timestamp >= (request.askedAt ?? 0));
  return row ? { answer: answerOf(row)!, sentence: row.systemMeta?.extra?.sentence ?? "" } : null;
}

export async function readPairingProgress(request: PairingRequest): Promise<PairingProgress> {
  const { messages, syncEngine } = getChatDb();
  const row = await messages.getByClientId(request.clientId);
  const wait = await syncEngine.getRoomWait(request.roomId);
  return {
    request: !row || row.softDeleted ? "gone" : row.eventId ? "sent" : row.status === "failed" ? "failed" : "waiting",
    waitsForKeys: wait?.reason === "keys",
    answer: row?.eventId ? await findAnswer(request, row) : null,
    computer: whereIsComputer(request.roomId, request.computer) ?? "invited",
  };
}

/** Whether nothing was ever written in the chat, here or on the server. Any doubt
 *  — a hole in the history, no connection — means no. */
async function isUnused(roomId: string): Promise<boolean> {
  const { db } = getChatDb();
  const room = await db.rooms.get(roomId);
  if (room?.clearedAtTs || await rowsOf(roomId).filter((row) => !isNothing(row)).first()) return false;

  const lines = new Set((await rowsOf(roomId).toArray())
    .filter((row) => isPairingTemplate(row.systemMeta?.template)).map((row) => row.eventId));
  const live = (sdkRoom(roomId)?.getLiveTimeline?.().getEvents() ?? []).map((e) => e.event);
  const newest = live[live.length - 1]?.event_id;
  if (!newest) return false;
  const matrix = getMatrixClientService();
  const token = await matrix.fetchTokenBefore(roomId, newest);
  if (!token) return false;
  const older = (await matrix.fetchMessagesPage(roomId, token, HISTORY_PAGE)).chunk as RawEvent[];
  const isWhole = [...older, ...live].some((e) => e.type === "m.room.create");
  return isWhole && [...older, ...live].every((e) => e.state_key !== undefined
    || e.type === "m.room.redaction" || lines.has(e.event_id ?? ""));
}

/**
 * Remove a chat made for a connection that did not come about: the computer has
 * left it or never entered, and nobody wrote anything. "inUse": the computer is
 * still there, so it is too early to say.
 */
export async function removeIfUnused(roomId: string): Promise<"removed" | "kept" | "inUse"> {
  const chatStore = useChatStore();
  try {
    const [computer, ...more] = othersIn(roomId);
    if (!computer || more.length > 0 || chatStore.activeRoomId === roomId) return "kept";
    const place = placeOf(computer.membership);
    if (place === "here") return "inUse";
    if (!await isUnused(roomId)) return "kept";
    // Otherwise it could still enter the chat after we have left.
    if (place === "invited") await getMatrixClientService().kick(roomId, computer.userId);
    await chatStore.removeRoom(roomId);
    forgetPairingRequest(roomId);
    return "removed";
  } catch (e) {
    console.warn("[pairing-chat] unused chat not removed:", roomId, e);
    return "kept"; // the next attempt cleans up, see removeUnusedPairingChats
  }
}

/** What earlier attempts left behind, for example because the app was closed. */
export async function removeUnusedPairingChats(exceptRoomId: string): Promise<void> {
  for (const roomId of pairingRequestRooms()) {
    if (roomId !== exceptRoomId) await removeIfUnused(roomId);
  }
}
