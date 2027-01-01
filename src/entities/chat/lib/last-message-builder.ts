import type { LocalRoom } from "@/shared/lib/local-db";
import { deriveOutboundStatus } from "@/shared/lib/local-db";
import type { Message, MessageStatus } from "../model/types";
import { MessageType } from "../model/types";

/** Resolve the effective preview body — prefer decrypted-cache value over
 *  raw "[encrypted]" / "m.bad.encrypted" / "** Unable to decrypt" placeholders.
 *
 *  WEE-43: an empty `rawPreview` is normalised to `undefined` so callers like
 *  `buildLastMessage` short-circuit to "no preview", letting `formatPreview`
 *  surface the localised "no messages" hint instead of building a Message with
 *  an empty content body. Older builds wrote `lastMessagePreview: ""` for
 *  fully-redacted rooms — this keeps that legacy data from rendering blank
 *  until the next message or redaction overwrites it. */
export function resolveLastMessagePreview(
  rawPreview: string | undefined,
  decryptedPreview?: string,
): string | undefined {
  if (rawPreview == null || rawPreview === "") return undefined;
  const isEncryptedPlaceholder = rawPreview === "[encrypted]"
    || rawPreview === "m.bad.encrypted"
    || rawPreview.startsWith("** Unable to decrypt");
  if (isEncryptedPlaceholder && decryptedPreview) return decryptedPreview;
  return rawPreview;
}

/** What the list marks the last message with, as the open chat does. Read marks
 *  are dates of message rows. The date of the entry is the server's: compared
 *  with that, a message both sides have read would keep one check mark. */
export function lastMessageStatus(lr: LocalRoom, fallbackTs = 0): MessageStatus {
  return deriveOutboundStatus(
    lr.lastMessageLocalStatus ?? "synced",
    lr.lastMessageRowTs ?? lr.lastMessageTimestamp ?? fallbackTs,
    lr.lastReadOutboundTs ?? 0,
  );
}

/** Single source of truth: build `ChatRoom.lastMessage` from a Dexie LocalRoom.
 *  Always invokes `deriveOutboundStatus` so the rendered status reflects the
 *  current `lastMessageLocalStatus` + outbound read watermark — never a stale
 *  snapshot frozen at first build.
 *
 *  Pass `decryptedPreview` to override "[encrypted]" placeholders with the
 *  decrypted body (sourced from `decryptedPreviewCache`).
 *
 *  Returns `undefined` when the room has no preview yet (fresh join, no history). */
export function buildLastMessage(
  lr: LocalRoom,
  decryptedPreview?: string,
): Message | undefined {
  const effectivePreview = resolveLastMessagePreview(lr.lastMessagePreview, decryptedPreview);
  if (effectivePreview == null) return undefined;

  const type = lr.lastMessageType ?? MessageType.text;
  return {
    id: lr.lastMessageEventId ?? "",
    roomId: lr.id,
    senderId: lr.lastMessageSenderId ?? "",
    content: effectivePreview,
    timestamp: lr.lastMessageTimestamp ?? 0,
    status: lastMessageStatus(lr),
    type,
    decryptionStatus: lr.lastMessageDecryptionStatus,
    // Call and system details belong to system records only. Rows written by
    // older builds can carry a previous call's info under a text message.
    callInfo: type === MessageType.system ? lr.lastMessageCallInfo : undefined,
    systemMeta: type === MessageType.system ? lr.lastMessageSystemMeta : undefined,
  };
}

/** Build `ChatRoom.lastMessage` from an in-memory `Message` while overriding
 *  the status with the Dexie-derived value when a `LocalRoom` is available.
 *
 *  **Single-source semantic**: Dexie owns transport status. When `lr` is
 *  provided, the returned `status` ALWAYS comes from
 *  `deriveOutboundStatus(lr.lastMessageLocalStatus, …)` — the caller's
 *  `msg.status` is overridden. This is intentional: in-memory mutation paths
 *  (`addMessage`, `updateMessageStatus`, `setMessages`, …) and Dexie observer
 *  paths (`mapLocalRoomToChatRoom`) must agree on transport state, otherwise
 *  the sidebar flickers as the two writers race.
 *
 *  Edge case: when an event arrives ahead of Dexie (e.g. fresh `read` receipt
 *  before `lastReadOutboundTs` is committed), the helper temporarily downgrades
 *  the status until Dexie catches up — typically within 1-2 ticks. This is
 *  preferred over the previous behaviour where in-memory state diverged
 *  permanently from Dexie until a full refresh.
 *
 *  When `lr` is absent, returns the message unchanged (caller has more info). */
export function lastMessageFromMessage(msg: Message, lr?: LocalRoom): Message {
  if (!lr) return msg;
  const derivedStatus = lastMessageStatus(lr, msg.timestamp);
  if (derivedStatus === msg.status) return msg;
  return { ...msg, status: derivedStatus };
}
