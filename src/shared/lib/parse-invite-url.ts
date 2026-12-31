/**
 * Deep-link parser for Forta Chat invite and room-join URLs.
 *
 * Android App Links deliver the URL verbatim; the Vue app itself still uses
 * hash routing (`#/invite?ref=...`), so every parser must accept both shapes
 * plus the `forta://` custom scheme fallback that kicks in when App Links
 * aren't verified.
 *
 *   https://forta.chat/invite?ref=<addr>
 *   https://forta.chat/#/invite?ref=<addr>
 *   https://www.forta.chat/invite?ref=<addr>
 *   forta://invite?ref=<addr>
 *
 * Join-room URLs follow the same pattern but carry `?room=<matrixRoomId>`,
 * plus the desktop-friendly path form used by Electron protocol handlers:
 *
 *   forta://room/<matrixRoomId>
 *   https://forta.chat/room/<matrixRoomId>
 *
 * An invite link with `bw=1&pair=<code>` is the QR code of Bastywin on a computer:
 * a kind of its own, never an ordinary invite (see bastywin-pair).
 *
 * The text may come from any QR code or app: only `https:` and `forta:` count, and
 * nothing before the host (`https://forta.chat@evil.example`) or behind it (a port).
 */

import { readPairingParams } from "./bastywin-pair";

/** Longer than any link we make (a join link with an encoded room ID: ~150). */
const MAX_URL_LENGTH = 1024;
const INVITE_HOSTS = ["forta.chat", "www.forta.chat"];
const CUSTOM_SCHEME = "forta:";

/** Bastyon addresses are base58-flavoured strings of 25–40 alphanumerics.
 *  Anything wider invites injection into Dexie/Matrix call paths.
 *  Exported so callers reuse the exact same shape check — a divergent copy
 *  elsewhere would create a split-brain validation gate. */
export const BASTYON_ADDRESS_RE = /^[A-Za-z0-9]{25,40}$/;

/** Matrix room IDs: `!localpart:server`. Localpart uses the Matrix-specified
 *  charset (`[A-Za-z0-9._=+-]`); notably no `/`, to block traversal-style
 *  payloads like `!../../evil:server`. */
export const MATRIX_ROOM_ID_RE = /^![A-Za-z0-9._=+\-]+:[A-Za-z0-9.\-]+(:\d+)?$/;

export interface InviteTarget {
  address: string;
}

export interface JoinTarget {
  roomId: string;
}

export interface PairingTarget {
  /** The account Bastywin uses on the computer. */
  address: string;
  /** One-time secret: straight to the pairing screen, no log and no storage. */
  code: string;
}

export type DeepLinkTarget =
  | ({ kind: "invite" } & InviteTarget)
  | ({ kind: "pairing" } & PairingTarget)
  | ({ kind: "join" } & JoinTarget);

interface NormalizedUrl {
  /** Logical path (e.g. "invite", "join", "post"), independent of hash vs path. */
  path: string;
  params: URLSearchParams;
  isForta: boolean;
  isCustomScheme: boolean;
}

function normalizeUrl(raw: string): NormalizedUrl | null {
  if (!raw || typeof raw !== "string" || raw.length > MAX_URL_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  const isCustomScheme = url.protocol === CUSTOM_SCHEME;
  const isForta = isCustomScheme || (url.protocol === "https:" && INVITE_HOSTS.includes(url.hostname));
  if (!isForta || url.username || url.password || url.port) return null;

  // Hash-based routing: `https://forta.chat/#/invite?ref=X`
  // The URL constructor leaves everything after `#` in `hash`, so we need a
  // second pass to pull out the inner path + query.
  if (url.hash && url.hash.length > 1) {
    const hashBody = url.hash.slice(1); // strip leading "#"
    // Accept `#/invite?ref=X`, `#invite?ref=X`, `#/invite/?ref=X`
    const withoutLeadingSlash = hashBody.replace(/^\//, "");
    const [pathPart, queryPart = ""] = withoutLeadingSlash.split("?");
    const cleanPath = pathPart.replace(/\/+$/, "");
    if (cleanPath) {
      return {
        path: cleanPath,
        params: new URLSearchParams(queryPart),
        isForta,
        isCustomScheme,
      };
    }
  }

  // Path-based routing. For `forta://invite?ref=X` the URL API puts "invite"
  // in `hostname` (no authority). Normalize that case first.
  // `forta://room/!id:server` → hostname="room", pathname="/!id:server"
  // — join host + path so room/<id> survives.
  let path: string;
  if (isCustomScheme) {
    const hostPart = url.hostname || "";
    const pathPart = url.pathname.replace(/^\//, "").replace(/\/+$/, "");
    path = [hostPart, pathPart].filter(Boolean).join("/");
  } else {
    path = url.pathname.replace(/^\//, "").replace(/\/+$/, "");
  }

  return {
    path,
    params: url.searchParams,
    isForta,
    isCustomScheme,
  };
}

function parseInviteOrPairing(raw: string): DeepLinkTarget | null {
  const normalized = normalizeUrl(raw);
  if (!normalized) return null;
  if (normalized.path !== "invite") return null;

  const ref = normalized.params.get("ref");
  if (!ref || !BASTYON_ADDRESS_RE.test(ref)) return null;

  const pairing = readPairingParams(normalized.params);
  if (pairing === "damaged") return null;
  return pairing ? { kind: "pairing", address: ref, code: pairing.code } : { kind: "invite", address: ref };
}

export function parseInviteUrl(raw: string): InviteTarget | null {
  const target = parseInviteOrPairing(raw);
  return target?.kind === "invite" ? { address: target.address } : null;
}

export function parseJoinUrl(raw: string): JoinTarget | null {
  const normalized = normalizeUrl(raw);
  if (!normalized) return null;

  // Query form: /join?room=… or forta://join?room=…
  if (normalized.path === "join") {
    const room = normalized.params.get("room");
    if (!room || !MATRIX_ROOM_ID_RE.test(room)) return null;
    return { roomId: room };
  }

  // Path form (Electron Phase 2): /room/<id> or forta://room/<id>
  // Also accept ?id= / ?room= on a bare `room` path.
  if (normalized.path === "room" || normalized.path.startsWith("room/")) {
    let room =
      normalized.params.get("room") ??
      normalized.params.get("id") ??
      null;
    if (!room && normalized.path.startsWith("room/")) {
      try {
        room = decodeURIComponent(normalized.path.slice("room/".length));
      } catch {
        room = normalized.path.slice("room/".length);
      }
    }
    if (!room || !MATRIX_ROOM_ID_RE.test(room)) return null;
    return { roomId: room };
  }

  return null;
}

export function parseDeepLink(raw: string): DeepLinkTarget | null {
  const invite = parseInviteOrPairing(raw);
  if (invite) return invite;

  const join = parseJoinUrl(raw);
  if (join) return { kind: "join", ...join };

  return null;
}
