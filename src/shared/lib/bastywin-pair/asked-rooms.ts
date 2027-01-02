/**
 * The chats in which this account asked a computer for a connection. An answer
 * counts only there, and a chat that came of nothing is cleaned up from here.
 * Room IDs, no code; cleared on logout (clear-account-storage).
 */

export const PAIRING_ROOMS_KEY = "forta-bastywin-rooms";
const MAX_ROOMS = 20;

/** Newest first. */
export function pairingRequestRooms(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PAIRING_ROOMS_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return []; // no storage here, or not our value
  }
}

function store(rooms: string[]): void {
  try {
    localStorage.setItem(PAIRING_ROOMS_KEY, JSON.stringify(rooms.slice(0, MAX_ROOMS)));
  } catch (e) {
    console.warn("[bastywin-pair] chats not remembered:", e);
  }
}

export function rememberPairingRequest(roomId: string): void {
  const rooms = pairingRequestRooms();
  if (rooms[0] !== roomId) store([roomId, ...rooms.filter((id) => id !== roomId)]);
}

export function forgetPairingRequest(roomId: string): void {
  store(pairingRequestRooms().filter((id) => id !== roomId));
}

export function hasAskedForPairing(roomId: string): boolean {
  return pairingRequestRooms().includes(roomId);
}
