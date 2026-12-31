import { defineStore } from "pinia";
import { computed, readonly, ref, shallowReadonly, shallowRef, watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { tRaw, type TranslationKey } from "@/shared/lib/i18n";
import { requestJoinRoom } from "@/shared/lib/join-room-request";
import type { PairingTarget } from "@/shared/lib/parse-invite-url";
import { useToast } from "@/shared/lib/use-toast";
import { classifyScan } from "../lib/classify-scan";
import { createPairingSession, type PairingFailure, type PairingSession, type PairingView } from "./pairing-session";

/** Hands the app a link as text (`detail`), exactly as the scanner would. */
export const OPEN_LINK_EVENT = "forta:open-link";

const TOAST_MS = 6_000;

const FAILURE_TEXT: Partial<Record<PairingFailure, TranslationKey>> = {
  expired: "system.bastywinExpired",
  late: "system.bastywinExpired",
  refused: "system.bastywinRefused",
  used: "system.bastywinUsed",
  wrong: "system.bastywinWrong",
};

/**
 * What a QR code or an app link opens, whichever way it came: every way in ends in
 * `openText` or, for a link that is read already, in `openPairing`. Opening shows
 * a screen and nothing else; what follows needs a tap there.
 */
export const useQrConnectStore = defineStore("qr-connect", () => {
  const auth = useAuthStore();
  const { toast } = useToast();

  const isPairingOpen = ref(false);
  const session = shallowRef<PairingSession | null>(null);

  const isLocked = shallowRef<() => boolean>(() => false);
  const isReady = computed(() => auth.isAuthenticated && !auth.registrationPending && !isLocked.value());
  /** A code that arrived too early. Not a ref, not in any storage: it is a secret. */
  let held: { target: PairingTarget; since: number } | null = null;

  /** The answer can take minutes: whoever closed the screen still gets to know it. */
  function announce({ phase, failure }: Readonly<PairingView>): void {
    if (isPairingOpen.value && isReady.value) return;
    if (phase === "connected") toast(tRaw("system.bastywinConnected"), "success", TOAST_MS);
    else toast(tRaw(FAILURE_TEXT[failure ?? "other"] ?? "system.bastywinFailed"), "error", TOAST_MS);
  }

  /** The code of Bastywin on a computer, from the scanner, an app link or the
   *  debugger. Asks the person; `since` is when the code arrived. */
  function openPairing(target: PairingTarget, since = Date.now()): void {
    held = null;
    if (!isReady.value) {
      held = { target, since };
      if (!isLocked.value()) toast(tRaw("qrConnect.signInFirst"), "info", TOAST_MS);
      return;
    }
    if (!session.value?.isFor(target)) {
      session.value?.stop();
      const isOwnAccount = target.address === auth.address;
      session.value = createPairingSession(target, { since, isOwnAccount, onEnd: announce });
    }
    isPairingOpen.value = true;
  }

  function closePairing(): void {
    isPairingOpen.value = false;
    session.value?.leave();
  }

  /** The one way in for a text from outside. */
  function openText(text: string): void {
    const scan = classifyScan(text, auth.address);
    if (scan.kind === "pairing") openPairing(scan);
    else if (scan.kind === "join") requestJoinRoom(scan.roomId);
    else toast(tRaw("pairing.notACode"), "error", TOAST_MS);
  }

  /** For the PIN lock, which connects itself here before the app is mounted. While
   *  the getter (over a ref) is true nothing is shown; what came opens after it. */
  function waitWhile(isAppLocked: () => boolean): void {
    isLocked.value = isAppLocked;
  }

  watch(isReady, () => {
    if (isReady.value && held) openPairing(held.target, held.since);
  });
  // Another account, or none: nothing of the last one stays.
  watch(() => auth.address, (_, before) => {
    if (!before) return;
    session.value?.stop();
    session.value = null;
    isPairingOpen.value = false;
    held = null;
  }, { flush: "sync" });

  return {
    isReady,
    isPairingOpen: readonly(isPairingOpen),
    session: shallowReadonly(session),
    openText,
    openPairing,
    closePairing,
    waitWhile,
  };
});
