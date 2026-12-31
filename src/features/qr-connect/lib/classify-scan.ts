import { parseBastyonProfileLink, parseBastyonRoomLink } from "@/shared/lib/bastyon-link";
import { parseDeepLink, type DeepLinkTarget } from "@/shared/lib/parse-invite-url";

/** What a scanned text is. Anybody can print a QR code: nothing of it is opened,
 *  sent or stored here, and a secret does not leave this function. */
export type Scan =
  | { kind: "person"; address: string }
  /** Bastywin on a computer, perhaps under the person's own account. */
  | { kind: "pairing"; address: string; code: string }
  | { kind: "join"; roomId: string }
  /** The person's own code. */
  | { kind: "self" }
  /** A sign-in code or a key. Its content is gone. */
  | { kind: "secret" }
  /** One of ours that cannot be used: cut, or made by a newer version. */
  | { kind: "damaged" }
  /** Somebody else's web page, shown with its real host. */
  | { kind: "link"; url: string; host: string }
  | { kind: "text"; text: string };

/** A QR code holds up to 4296 characters. More comes only from a crafted link. */
const MAX_TEXT = 4296;
const MAX_SHOWN = 500;

const HEX_KEY_RE = /^(0x)?[0-9a-f]{64}([0-9a-f]{64})?$/i;
const WIF_KEY_RE = /^[1-9A-HJ-NP-Za-km-z]{51,52}$/;
/** The same key among other words, by the first letters Bitcoin and Pocketnet keys
 *  have. A hex key cannot be told from a transaction ID there. */
const WIF_INSIDE_RE = /(^|[^1-9A-HJ-NP-Za-km-z])[2569cKL][1-9A-HJ-NP-Za-km-z]{50,51}($|[^1-9A-HJ-NP-Za-km-z])/;
const EXTENDED_KEY_RE = /[a-z]prv[1-9A-HJ-NP-Za-km-z]{60,}/;
const PHRASE_LENGTHS = [12, 15, 18, 21, 24];
const ADDRESS_RE = /^P[1-9A-HJ-NP-Za-km-z]{33}$/;
// eslint-disable-next-line no-control-regex
const INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]+/g;

/** The sign-in code (`private:<key>`, entities/auth/lib/login-qr) however it is
 *  written, and the bare keys and recovery phrases other apps put into codes. */
function isSecret(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  if (/private(:|%3a)/i.test(compact) || EXTENDED_KEY_RE.test(compact)) return true;
  if (HEX_KEY_RE.test(compact) || WIF_KEY_RE.test(compact) || WIF_INSIDE_RE.test(text)) return true;
  const words = text.toLowerCase().split(/[\s,]+/);
  return PHRASE_LENGTHS.includes(words.length) && words.every((word) => /^[a-z]{3,8}$/.test(word));
}

/** Visible characters only — a code must not reverse or hide a part of itself. */
function toShown(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > MAX_SHOWN ? `${chars.slice(0, MAX_SHOWN - 1).join("")}…` : chars.join("");
}

function parseWebLink(text: string): URL | null {
  if (!/^https?:/i.test(text) || /\s/.test(text)) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** One of our own links, whatever is wrong with it. */
function isFortaLink(text: string): boolean {
  if (/^forta:/i.test(text)) return true;
  const url = parseWebLink(text);
  return url?.protocol === "https:" && /^(www\.)?forta\.chat$/.test(url.hostname)
    && /^\/?#?\/?(invite|join|room)\b/.test(url.pathname + url.hash);
}

function classifyTarget(target: DeepLinkTarget, ownAddress: string | null): Scan {
  if (target.kind !== "invite") return target;
  return target.address === ownAddress ? { kind: "self" } : { kind: "person", address: target.address };
}

export function classifyScan(raw: string, ownAddress: string | null = null): Scan {
  if (typeof raw !== "string" || raw.length > MAX_TEXT) return { kind: "damaged" };
  const text = raw.replace(INVISIBLE_RE, " ").trim();
  if (!text) return { kind: "damaged" };
  // First of all: nothing below may ever see a key.
  if (isSecret(text)) return { kind: "secret" };

  const target = parseDeepLink(text);
  if (target) return classifyTarget(target, ownAddress);
  if (isFortaLink(text)) return { kind: "damaged" };

  const address = ADDRESS_RE.test(text) ? text : parseBastyonProfileLink(text)?.address;
  if (address) return classifyTarget({ kind: "invite", address }, ownAddress);
  const room = parseBastyonRoomLink(text);
  if (room) return { kind: "join", roomId: room.roomId };

  // The parsed form: a look-alike host shows as xn--…, "forta.chat@evil.com" as evil.com.
  const link = parseWebLink(text);
  if (link) return { kind: "link", url: toShown(link.href), host: link.hostname };
  return { kind: "text", text: toShown(text) };
}

/** The same code still in front of the camera? Holds nothing secret. */
export function scanKey(scan: Scan): string {
  switch (scan.kind) {
    case "person":
    case "pairing": return `${scan.kind} ${scan.address}`;
    case "join": return `join ${scan.roomId}`;
    case "link": return `link ${scan.url}`;
    case "text": return `text ${scan.text}`;
    default: return scan.kind;
  }
}
