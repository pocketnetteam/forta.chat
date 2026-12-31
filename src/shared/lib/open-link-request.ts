import { tRaw } from "@/shared/lib/i18n";
import { parseDeepLink } from "@/shared/lib/parse-invite-url";
import { useToast } from "@/shared/lib/use-toast";

/**
 * Hand the app a text from outside, as if it had just been scanned: App.vue passes
 * it to features/qr-connect, which finds out what it is and asks the person before
 * anything happens. Also the way in for a debugger:
 * `dispatchEvent(new CustomEvent("forta:open-link", { detail: "https://forta.chat/…" }))`.
 */
export const OPEN_LINK_EVENT = "forta:open-link";

/** localStorage: the address from an invite link that was opened before somebody was
 *  signed in. */
export const REFERRAL_KEY = "bastyon-chat-referral";

const NOTE_MS = 6_000;

export function requestOpenLink(text: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT, { detail: text }));
}

/** For a link that was tapped in a chat. True if it is one of ours: to a person or a
 *  group, it opens in the app. */
export function openOwnLink(href: string): boolean {
  const target = parseDeepLink(href);
  // A pairing code belongs to a computer the person sits at. One that came in a
  // message is somebody else's.
  if (target?.kind === "pairing") useToast().toast(tRaw("pairing.scanInApp"), "info", NOTE_MS);
  else if (target) requestOpenLink(href);
  return !!target;
}
