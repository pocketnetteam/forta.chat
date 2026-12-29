/** The homeserver is part of a Matrix identity, including on older Bastyon servers. */
export function matrixSenderId(value: unknown): string | undefined {
  return typeof value === "string" && /^@[^:\s]+:[^\s]+$/.test(value) ? value : undefined;
}

/** Called on a base event obtained from the specified room's timeline or stored raw event. */
export function originalEventSender(raw: unknown, eventId: string, roomId: string): string | undefined {
  if (!eventId || !raw || typeof raw !== "object" || !("event_id" in raw) || raw.event_id !== eventId) return;
  if ("room_id" in raw && raw.room_id !== roomId) return;
  return "sender" in raw ? matrixSenderId(raw.sender) : undefined;
}

/** Old encrypted rows sometimes still carry their original authenticated event envelope. */
export function storedEventSender(body: string | undefined, eventId: string, roomId: string): string | undefined {
  if (!body) return;
  try {
    return originalEventSender(JSON.parse(body), eventId, roomId);
  } catch {
    return undefined;
  }
}

/** Sender from the replacement envelope in its delivery room. */
export function replacementEventSender(raw: Record<string, unknown>, roomId: string): string | undefined {
  return typeof raw.event_id === "string" ? originalEventSender(raw, raw.event_id, roomId) : undefined;
}

// Some homeservers omit unsigned.transaction_id from /sync. Carry only the
// random per-message UUID, never a device, session or user identifier.
const SEND_ID = "chat.forta.send_id";
const SEND_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function withSendId(content: object, txnId?: string): object {
  if (!txnId || !SEND_UUID.test(txnId) || "m.new_content" in content) return content;
  return { ...content, [SEND_ID]: txnId };
}

/** Only this account's server echo may identify a local outgoing transaction. */
export function ownEventTransaction(
  raw: unknown, eventId: string, roomId: string, currentUser: string | null | undefined,
): string | undefined {
  if (typeof eventId !== "string" || !eventId.startsWith("$") || !currentUser ||
      originalEventSender(raw, eventId, roomId) !== currentUser) return;
  const { unsigned, type, content } = raw as {
    unsigned?: { transaction_id?: unknown }; type?: unknown; content?: Record<string, unknown>;
  };
  const txn = unsigned?.transaction_id;
  if (typeof txn === "string" && txn.length > 0) return txn;
  const id = content?.[SEND_ID];
  if (type !== "m.room.message" || content?.["m.new_content"]) return;
  return typeof id === "string" && SEND_UUID.test(id) ? id : undefined;
}
