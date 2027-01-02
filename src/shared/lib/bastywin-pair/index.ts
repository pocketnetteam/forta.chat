/**
 * Pairing with Bastywin on a computer, format v1. Agreed with the Bastywin side;
 * whatever depends on the format is in this folder, nowhere else.
 *
 *   QR code     https://forta.chat/invite?ref=<computer account>&bw=1&pair=<code>
 *   phone     → bastywin-pair:v1:<code>
 *   computer  → bastywin-pair-ok:v1\n<sentence>
 *             | bastywin-pair-no:v1:<expired|refused|used|wrong>\n<sentence>
 *
 * The messages are ordinary encrypted texts in the private chat of the two
 * accounts. The code is 16 random bytes, shown for five minutes and good for one
 * phone: it goes into the outbox and nowhere else — no log, preview or draft.
 * A build that does not know the format shows the texts as they are.
 */

import { hasAskedForPairing, rememberPairingRequest } from "./asked-rooms";

export { forgetPairingRequest, hasAskedForPairing, pairingRequestRooms, rememberPairingRequest } from "./asked-rooms";

/** How long a code is good for. The QR code does not say when it was made, so on
 *  the phone this counts from the moment it was scanned. */
export const PAIRING_CODE_TTL_MS = 5 * 60_000;

const CODE_RE = /^[A-Za-z0-9_-]{22}$/;
const REQUEST = "bastywin-pair:v1:";
const REQUEST_RE = /^bastywin-pair:v1:[A-Za-z0-9_-]{0,64}\s*$/;
const REQUEST_ANYWHERE_RE = /bastywin-pair:v1:[A-Za-z0-9_-]+/g;
const OK = "bastywin-pair-ok:v1";
const NO = "bastywin-pair-no:v1";
const MAX_SENTENCE_LENGTH = 200;

const REFUSALS = ["expired", "refused", "used", "wrong"] as const;
/** `other`: a reason this build does not know. The sentence says what it is. */
export type PairingRefusal = (typeof REFUSALS)[number] | "other";
export type PairingAnswer = "ok" | PairingRefusal;

export type PairingMessage =
  | { kind: "request" }
  | { kind: "answer"; answer: PairingAnswer; sentence: string };

/** What the chat keeps of such a message, see `Message.systemMeta`. */
export interface PairingSystemMeta {
  template: string;
  senderAddr: string;
  extra?: { answer: PairingAnswer; sentence: string };
}

export function isPairingCode(code: unknown): code is string {
  return typeof code === "string" && CODE_RE.test(code);
}

/** What an invite link says about pairing: nothing (null), a code, or something
 *  this build cannot use — a cut code, or a later format. */
export function readPairingParams(params: URLSearchParams): { code: string } | "damaged" | null {
  if (!params.has("bw") && !params.has("pair")) return null;
  const code = params.get("pair");
  return params.get("bw") === "1" && isPairingCode(code) ? { code } : "damaged";
}

/** Whether a text holds a pairing link: such a link is not looked up for a preview. */
export function hasPairingLink(text: string): boolean {
  return /[?&]pair=[A-Za-z0-9_-]/.test(text) && /[?&]bw=/.test(text);
}

/** The text that takes the code to the computer. Only for the encrypted outbox. */
export function buildPairingRequest(code: string): string {
  if (!isPairingCode(code)) throw new Error("Not a pairing code");
  return REQUEST + code;
}

/** The computer's sentence is shown to the person: one line of visible text. */
function toSentence(text: string): string {
  const visible = text
    // Control and format characters, among them the ones that reverse the text.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(visible);
  return chars.length > MAX_SENTENCE_LENGTH ? `${chars.slice(0, MAX_SENTENCE_LENGTH - 1).join("")}…` : visible;
}

/** Null for every other text. The first line must be the technical one, whole. */
export function parsePairingMessage(body: string): PairingMessage | null {
  if (typeof body !== "string" || !body.startsWith("bastywin-pair")) return null;
  if (REQUEST_RE.test(body)) return { kind: "request" };

  const lineEnd = body.search(/[\r\n]/);
  const firstLine = (lineEnd < 0 ? body : body.slice(0, lineEnd)).trimEnd();
  const sentence = lineEnd < 0 ? "" : toSentence(body.slice(lineEnd));
  if (firstLine === OK) return { kind: "answer", answer: "ok", sentence };
  if (firstLine !== NO && !firstLine.startsWith(`${NO}:`)) return null;
  const reason = firstLine.slice(NO.length + 1);
  return { kind: "answer", answer: REFUSALS.find((known) => known === reason) ?? "other", sentence };
}

/** Take the code out of a decrypted text. Applied where a text is decrypted, so
 *  that neither the message list nor a preview, quote, search or notification
 *  ever has it. The rest of the text stays recognisable for `parsePairingMessage`. */
export function hidePairingCode(text: string): string {
  return typeof text === "string" && text.includes(REQUEST) ? text.replace(REQUEST_ANYWHERE_RE, REQUEST) : text;
}

const ANSWER_TEMPLATES: Record<PairingAnswer, string> = {
  ok: "system.bastywinConnected",
  expired: "system.bastywinExpired",
  refused: "system.bastywinRefused",
  used: "system.bastywinUsed",
  wrong: "system.bastywinWrong",
  other: "system.bastywinFailed",
};
export const PAIRING_REQUEST_TEMPLATE = "system.bastywinRequest";
const PAIRING_NOTICE_TEMPLATE = "system.bastywinNotice";
/** `content` of such a line. The template says what to show; an empty content
 *  would read as "no messages yet" in the chat list. */
export const PAIRING_LINE_CONTENT = "Bastywin";

/** True for the small lines that stand for a pairing message. */
export function isPairingTemplate(template: string | undefined): boolean {
  return !!template && (template === PAIRING_REQUEST_TEMPLATE || template === PAIRING_NOTICE_TEMPLATE
    || Object.values(ANSWER_TEMPLATES).includes(template));
}

/**
 * The small line the chat shows for a pairing message; null for any other text.
 *
 * Only our own fixed wording: the computer's sentence is kept beside it for the
 * pairing screen. Anybody can write `bastywin-pair-ok:v1`, so "Connected to
 * Bastywin" appears only in a chat where this account asked for it — elsewhere
 * the line just says what the message is about.
 *
 * `body` must come from an encrypted event: the server could write a plain one.
 */
export function pairingSystemMeta(
  message: { roomId: string; senderId: string; isOwn: boolean; body: string },
): PairingSystemMeta | null {
  const parsed = parsePairingMessage(message.body);
  if (!parsed) return null;
  const senderAddr = message.senderId;
  if (parsed.kind === "request") {
    if (message.isOwn) rememberPairingRequest(message.roomId);
    return { template: PAIRING_REQUEST_TEMPLATE, senderAddr };
  }
  if (message.isOwn || !hasAskedForPairing(message.roomId)) return { template: PAIRING_NOTICE_TEMPLATE, senderAddr };
  const { answer, sentence } = parsed;
  return { template: ANSWER_TEMPLATES[answer], senderAddr, extra: { answer, sentence } };
}
