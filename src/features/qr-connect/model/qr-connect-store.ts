import { defineStore } from "pinia";
import { computed, shallowReadonly, shallowRef, watch } from "vue";
import { useAuthStore } from "@/entities/auth";
import { hapticImpact } from "@/shared/lib/haptics";
import { tRaw, type TranslationKey } from "@/shared/lib/i18n";
import { requestJoinRoom } from "@/shared/lib/join-room-request";
import { REFERRAL_KEY } from "@/shared/lib/open-link-request";
import { BASTYON_ADDRESS_RE, type PairingTarget } from "@/shared/lib/parse-invite-url";
import { useToast } from "@/shared/lib/use-toast";
import { classifyScan, scanKey, type Scan } from "../lib/classify-scan";
import { createSightings } from "../lib/sightings";
import { createPairingSession, type PairingFailure, type PairingSession, type PairingView } from "./pairing-session";

/** A code there is nothing to open for. */
export type Note = Extract<Scan, { kind: "self" | "secret" | "damaged" | "link" | "text" }>;

export type QrView =
  | { name: "myCode" }
  | { name: "scanner" }
  | { name: "person"; address: string }
  | { name: "note"; note: Note }
  /** `session` has the rest. */
  | { name: "pairing" };

const TOAST_MS = 6_000;

const FAILURE_TEXT: Partial<Record<PairingFailure, TranslationKey>> = {
  expired: "system.bastywinExpired",
  late: "system.bastywinExpired",
  refused: "system.bastywinRefused",
  used: "system.bastywinUsed",
  wrong: "system.bastywinWrong",
};

/**
 * The QR screens, and what a QR code or an app link opens, whichever way it came:
 * every text from outside ends in `openText`, a link that is read already in
 * `openPerson` or `openPairing`. Opening shows a screen and nothing else; what
 * follows needs a tap there.
 */
export const useQrConnectStore = defineStore("qr-connect", () => {
  const auth = useAuthStore();
  const { toast } = useToast();

  /** The screen in view is the last one, Back leads to the one before. */
  const views = shallowRef<QrView[]>([]);
  const view = computed<QrView | null>(() => views.value[views.value.length - 1] ?? null);
  const session = shallowRef<PairingSession | null>(null);
  let sightings = createSightings();

  const isLocked = shallowRef<() => boolean>(() => false);
  const isReady = computed(() => auth.isAuthenticated && !auth.registrationPending && !isLocked.value());
  /** What arrived too early. Not a ref, not in any storage: it can hold a secret. */
  let held: (() => void) | null = null;

  function setViews(next: QrView[]): void {
    const wasPairing = view.value?.name === "pairing";
    views.value = next;
    if (wasPairing && view.value?.name !== "pairing") session.value?.leave();
  }

  /** Scanner and "My QR code" lead to each other. A person or a computer takes the
   *  scanner's place: whoever goes back has no use for the camera any more. */
  function show(next: QrView): void {
    const isResult = next.name === "person" || next.name === "pairing";
    const below = views.value.filter(({ name }) => name === "myCode" || (name === "scanner" && !isResult));
    const earlier = below.findIndex(({ name }) => name === next.name);
    if (next.name === "scanner" && earlier < 0) sightings = createSightings();
    setViews([...(earlier < 0 ? below : below.slice(0, earlier)), next]);
  }

  const back = () => setViews(views.value.slice(0, -1));
  const close = () => setViews([]);

  /** Opens it now, or once somebody is signed in and the app is unlocked. The newest
   *  one counts. */
  function whenReady(action: () => void): void {
    held = null;
    localStorage.removeItem(REFERRAL_KEY);
    if (isReady.value) return action();
    held = action;
    if (!isLocked.value()) toast(tRaw("qrConnect.signInFirst"), "info", TOAST_MS);
  }

  function openPerson(address: string): void {
    whenReady(() => show(address === auth.address
      ? { name: "note", note: { kind: "self" } }
      : { name: "person", address }));
    // Public, so it may wait in the storage: signing up can take a restart.
    if (!isReady.value) localStorage.setItem(REFERRAL_KEY, address);
  }

  /** The answer can take minutes: whoever closed the screen still gets to know it. */
  function announce({ phase, failure }: Readonly<PairingView>): void {
    if (view.value?.name === "pairing" && isReady.value) return;
    if (phase === "connected") toast(tRaw("system.bastywinConnected"), "success", TOAST_MS);
    else toast(tRaw(FAILURE_TEXT[failure ?? "other"] ?? "system.bastywinFailed"), "error", TOAST_MS);
  }

  /** The code of Bastywin on a computer, from the scanner, an app link or the debugger. */
  function openPairing(target: PairingTarget): void {
    const since = Date.now();
    whenReady(() => {
      if (!session.value?.isFor(target)) {
        session.value?.stop();
        const isOwnAccount = target.address === auth.address;
        session.value = createPairingSession(target, { since, isOwnAccount, onEnd: announce });
      }
      show({ name: "pairing" });
    });
  }

  /** The group's own preview asks whether to join. */
  function openGroup(roomId: string): void {
    close();
    if (!auth.matrixReady) toast(tRaw("pairing.chatServer"), "info", TOAST_MS);
    requestJoinRoom(roomId);
  }

  function open(scan: Scan): void {
    if (scan.kind === "person") openPerson(scan.address);
    else if (scan.kind === "self" && auth.address) openPerson(auth.address); // whose it is, shows when it opens
    else if (scan.kind === "pairing") openPairing(scan);
    else if (scan.kind === "join") whenReady(() => openGroup(scan.roomId));
    else whenReady(() => show({ name: "note", note: scan }));
  }

  /** The one way in for a text from outside. */
  function openText(text: string): void {
    open(classifyScan(text, auth.address));
  }

  /** The one way in for the camera: what one look at its picture found, or null. */
  function look(text: string | null): void {
    if (view.value?.name !== "scanner") return;
    const scan = text === null ? null : classifyScan(text, auth.address);
    if (!sightings.isNew(scan && scanKey(scan)) || !scan) return;
    hapticImpact("LIGHT").catch(() => undefined);
    open(scan);
  }

  /** For the PIN lock, which connects itself here before the app is mounted. While
   *  the getter (over a ref) is true nothing is shown; what came opens after it. */
  function waitWhile(isAppLocked: () => boolean): void {
    isLocked.value = isAppLocked;
  }

  // Another account, or none: nothing of the last one stays.
  watch(() => auth.address, (_, before) => {
    if (!before) return;
    session.value?.stop();
    session.value = null;
    held = null;
    close();
  }, { flush: "sync" });
  // At the start this also takes over a link that was opened in a browser, or before
  // the app was closed: whoever is not signed in hears that it is not lost.
  watch(isReady, (ready) => {
    const stored = localStorage.getItem(REFERRAL_KEY);
    if (ready && held) whenReady(held);
    else if (stored && BASTYON_ADDRESS_RE.test(stored)) openPerson(stored);
  }, { immediate: true });

  return {
    isReady,
    isOpen: computed(() => views.value.length > 0),
    view,
    session: shallowReadonly(session),
    show,
    back,
    close,
    openText,
    openPerson,
    openPairing,
    look,
    waitWhile,
  };
});
