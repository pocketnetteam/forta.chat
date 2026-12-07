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

/** Only this account's server echo may identify a local outgoing transaction. */
export function ownEventTransaction(
  raw: unknown, eventId: string, roomId: string, currentUser: string | null | undefined,
): string | undefined {
  if (typeof eventId !== "string" || !eventId.startsWith("$") || !currentUser ||
      originalEventSender(raw, eventId, roomId) !== currentUser) return;
  const unsigned = (raw as { unsigned?: unknown }).unsigned;
  if (!unsigned || typeof unsigned !== "object" || !("transaction_id" in unsigned)) return;
  return typeof unsigned.transaction_id === "string" && unsigned.transaction_id.length > 0
    ? unsigned.transaction_id : undefined;
}
