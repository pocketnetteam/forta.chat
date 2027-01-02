import { MessageType } from "@/entities/chat/model/types";
import { buildTransferMessageBody } from "@/shared/lib/bastyon-link";
import { chatDbAccount, getChatDb } from "@/shared/lib/local-db";

export interface TransferMessage {
  /** Belongs to the payment: whoever asks again, the message stays the only one. */
  clientId: string;
  account: string;
  roomId: string;
  txId: string;
  note?: string;
}

/**
 * Announce a PKOIN transfer the way Bastyon does: a plain message with the
 * `bastyon://i?stx=<txid>` link (plus the sender's note). The receiving side
 * renders it from the chain, see buildTransferMessageBody.
 *
 * False: the chats of this account are not open now, so nothing is written.
 */
export async function queueTransferMessage(message: TransferMessage): Promise<boolean> {
  const { clientId, account, roomId } = message;
  if (chatDbAccount() !== account) return false;
  const { db, messages, syncEngine } = getChatDb();
  const content = buildTransferMessageBody(message.txId, message.note);
  await db.transaction("rw", [db.messages, db.rooms, db.pendingOps], async () => {
    if (await messages.getByClientId(clientId)) return;
    await messages.createLocal({ clientId, roomId, senderId: account, content, type: MessageType.text });
    await syncEngine.enqueue("send_message", roomId, { content, noPreview: true }, clientId);
  });
  return true;
}
