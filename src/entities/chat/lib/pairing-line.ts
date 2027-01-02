import { PAIRING_LINE_CONTENT, pairingSystemMeta, parsePairingMessage } from "@/shared/lib/bastywin-pair";
import { tRaw } from "@/shared/lib/i18n";
import { matrixIdToAddress } from "./chat-helpers";
import { MessageStatus, MessageType, type Message } from "../model/types";

/** The small line the chat shows for a Bastywin pairing message, null for any
 *  other. `body` is the decrypted text. An event that is not encrypted never
 *  counts: the server could have written it. */
export function buildPairingLine(
  raw: Record<string, unknown>, roomId: string, body: string, isOwn: boolean,
): Message | null {
  if (!parsePairingMessage(body)) return null;
  if ((raw.content as Record<string, unknown> | undefined)?.msgtype !== "m.encrypted") return null;
  const senderId = matrixIdToAddress(raw.sender as string);
  const systemMeta = pairingSystemMeta({ roomId, senderId, isOwn, body });
  return systemMeta && {
    id: raw.event_id as string,
    roomId,
    senderId,
    content: PAIRING_LINE_CONTENT,
    timestamp: (raw.origin_server_ts as number) ?? 0,
    status: MessageStatus.sent,
    type: MessageType.system,
    systemMeta,
  };
}

/** A decrypted text for the chat list, before the message itself was read. */
export function previewOfDecrypted(body: string): string {
  return parsePairingMessage(body) ? tRaw("system.bastywinNotice") : body;
}
