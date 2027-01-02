/**
 * Locking and unlocking. There are two kinds of locked:
 *
 * - The page starts locked: nothing of an account has been read, and the app is
 *   not even set up before a PIN has opened the vault ({@link startLocked}).
 * - The lock goes up over the running app ({@link lockNow}): everything is
 *   hidden, the private keys leave memory, messages and calls go on arriving.
 *
 * A PIN that opens other accounts than the ones the app is running with never
 * switches them in place. The page starts anew, so that nothing of the accounts
 * from before is left in memory, on the screen or in the history.
 */
import { shallowRef } from "vue";
import { useAuthStore } from "@/entities/auth";
import { carryMnemonic } from "@/entities/auth/lib/mnemonic-storage";
import { useCallStore } from "@/entities/call";
import { PinAttempts } from "@/shared/lib/app-lock/attempts";
import { lockPlatform } from "@/shared/lib/app-lock/lock-platform";
import type { NativeLockState } from "@/shared/lib/app-lock/lock-plugin";
import { notePinEntry } from "@/shared/lib/app-lock/pin-prompt";
import { readLockSettings } from "@/shared/lib/app-lock/lock-settings";
import { isAppLocked, setAppLocked } from "@/shared/lib/app-lock";
import { closeNotifications } from "@/shared/lib/notifications/web-notifier";
import { pageColor } from "@/shared/lib/page-color";
import { currentVault, isVaultOn, setCurrentVault, touchVault, vaultDisk } from "@/shared/lib/vault";
import { absorbLeftovers, discardVault, dissolveVault } from "@/shared/lib/vault/migration";
import { Vault, type UnlockResult, type VaultFailure } from "@/shared/lib/vault/vault";
import { SHARE_ENTRY } from "@/shared/lib/share-target";
import { renewStorage } from "./storage-renewal";

export type PinResult =
  | { kind: "opened" }
  /** The PIN opens other accounts. The page is starting anew; `again`: it could
   *  not take the keys along and will ask once more. */
  | { kind: "restarting"; again: boolean }
  /** The same, but a call is running: it would be cut off. */
  | { kind: "in-call" }
  | { kind: "wrong"; waitMs: number }
  | { kind: "wait"; waitMs: number }
  | { kind: "broken"; reason: Exclude<VaultFailure, "wrong-pin"> };

export const pinAttempts = new PinAttempts(lockPlatform.attempts);

/** The app is set up and running behind the lock. */
let isRunning = false;
export const LOCK_SIGNAL_KEY = "forta-chat:lock-signal";
const LOCKED_CLASS = "app-locked";
/** Told to the lock screen after a restart that could not take the keys along. */
const ASK_AGAIN_KEY = "forta-chat:pin-again";
export const isAskedAgain = shallowRef(false);
/** A call was accepted before the app had started: the PIN comes first. */
export const isCallWaiting = shallowRef(false);

export const newVault = (): Vault => new Vault(vaultDisk, () => lockPlatform.deviceKeys[0]);

/** What can only be said once the vault has been opened. */
function openedState(): Partial<NativeLockState> {
  if (!isVaultOn()) return { accounts: null };
  const vault = currentVault();
  if (!vault || vault.state === "locked") return {};
  const { autoLockMinutes, lockedNotifications } = readLockSettings();
  return {
    autoLockMs: autoLockMinutes * 60_000,
    notifications: lockedNotifications,
    accounts: vault.scope === "account" ? vault.accounts().map(({ address }) => address) : null,
  };
}

export function tellPlatform(): Promise<void> {
  return lockPlatform
    .setState({ pin: isVaultOn(), locked: isAppLocked(), color: pageColor() ?? undefined, ...openedState() })
    .catch((error: unknown) => console.warn("[app-lock] native state not updated:", errorName(error)));
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "error");

function showLocked(locked: boolean): void {
  document.documentElement.classList.toggle(LOCKED_CLASS, locked);
  setAppLocked(locked);
}

/** Check a PIN and open what it opens. One at a time: the caller waits. */
export async function enterPin(pin: string): Promise<PinResult> {
  const vault = currentVault();
  if (!vault) throw new Error("No vault");
  const waitMs = await pinAttempts.wait();
  if (waitMs > 0) return { kind: "wait", waitMs };
  const attempt = await pinAttempts.begin();
  let result: UnlockResult;
  try {
    result = await vault.unlock(pin);
  } catch (error) {
    // The hardware key did not answer. Nobody knows whether the PIN was right.
    await attempt.passed();
    throw error;
  }
  if (!result.ok && result.reason === "wrong-pin") return { kind: "wrong", waitMs: await pinAttempts.wait() };
  await attempt.passed();
  if (!result.ok) return { kind: "broken", reason: result.reason as Exclude<VaultFailure, "wrong-pin"> };
  if (result.ticket) return openOthers(vault, result.ticket);
  notePinEntry();
  if (isRunning) {
    if (!isOwnAccountThere()) return startAgain();
    useAuthStore().resumeAfterUnlock();
    showLocked(false);
    void tellPlatform();
  }
  return { kind: "opened" };
}

/** Another tab can sign out the account that this page is running with. */
export const isOwnAccountThere = (): boolean => currentVault()?.active() === useAuthStore().activeAddress;

function startAgain(): PinResult {
  sessionStorage.setItem(ASK_AGAIN_KEY, "1");
  location.reload();
  return { kind: "restarting", again: true };
}

/** What outlives the restart: the keys, and what is being shared into Forta. */
interface Handover {
  ticket: string;
  share: string | null;
}

async function openOthers(vault: Vault, ticket: string): Promise<PinResult> {
  if (useCallStore().hasLiveCall) return { kind: "in-call" };
  const handover: Handover = { ticket, share: vault.get(null, SHARE_ENTRY) };
  const isTaken = await lockPlatform.putTicket(JSON.stringify(handover)).catch(() => false);
  if (!isTaken) sessionStorage.setItem(ASK_AGAIN_KEY, "1");
  closeNotifications(); // of the accounts from before
  // Under the lock nothing but tokens and drafts can still be waiting.
  await vault.flush().catch(() => undefined);
  location.reload();
  return { kind: "restarting", again: !isTaken };
}

async function takeHandover(vault: Vault): Promise<boolean> {
  try {
    const raw = await lockPlatform.takeTicket();
    if (!raw) return false;
    const { ticket, share } = JSON.parse(raw) as Handover;
    if (!(await vault.adopt(ticket)).ok) return false;
    notePinEntry();
    if (share) vault.set(null, SHARE_ENTRY, share);
    return true;
  } catch {
    return false; // the PIN has to be entered again
  }
}

const noVault = (): void => setCurrentVault(null);

/** Without a vault from here on: the secrets are back where they are without a PIN. */
export async function dropVault(vault: Vault): Promise<void> {
  await carryMnemonic(() => dissolveVault(vault, vaultDisk, noVault));
  await lockPlatform.attempts.write(null).catch(() => undefined);
}

/** The same for one without accounts. False: another tab has added one, and it stays. */
export async function dropEmptyVault(vault: Vault): Promise<boolean> {
  const isGone = await carryMnemonic(() => discardVault(vault, vaultDisk, noVault));
  if (isGone) await lockPlatform.attempts.write(null).catch(() => undefined);
  return isGone;
}

/** What has been waiting for a PIN that opens the vault, best effort all of it. */
async function settleAfterStart(vault: Vault, isGivenUp: boolean): Promise<void> {
  await absorbLeftovers(vault, vaultDisk).catch((error: unknown) => {
    // The plain copies stay where they are; the next start tries again.
    console.warn("[app-lock] leftovers were not taken in:", errorName(error));
  });
  if (isGivenUp && vault.scope === "main") {
    try {
      // The app may still keep old files in case the vault cannot be opened. It was.
      await lockPlatform.setState({ pin: true, locked: false });
      await dropVault(vault);
    } catch (error) {
      console.warn("[app-lock] the PIN could not be turned off:", errorName(error));
    }
  }
  if (!isVaultOn()) return;
  void lockPlatform.deviceKeys[0].keepOnly(vault.deviceKey).catch(() => undefined);
  void renewStorage();
}

/**
 * The page starts with a PIN set. Resolves once the vault is open; until then
 * `askPin` shows the lock screen, and nothing of an account is read.
 */
export async function startLocked(askPin: () => Promise<void>): Promise<void> {
  const vault = newVault();
  setCurrentVault(vault);
  showLocked(true);
  // The PIN was turned off, but the app was closed before that was on the disk.
  const { isGivenUp } = vaultDisk;
  isAskedAgain.value = isGivenUp || sessionStorage.getItem(ASK_AGAIN_KEY) !== null;
  sessionStorage.removeItem(ASK_AGAIN_KEY);
  try {
    await tellPlatform();
    if (!(await takeHandover(vault))) {
      void lockPlatform.uncover().catch(() => undefined);
      void lockPlatform.isCallWaiting().then((waiting) => { isCallWaiting.value = waiting; }).catch(() => undefined);
      await askPin();
      isCallWaiting.value = false;
    }
    await settleAfterStart(vault, isGivenUp);
    touchVault();
  } finally {
    showLocked(false);
  }
  await tellPlatform();
}

/** From here on the lock goes up over the running app. Without the layer that
 *  asks for the PIN (it was turned off) nothing may stay hidden. */
export function setRunning(running: boolean): void {
  isRunning = running;
  if (!running) showLocked(false);
}

type AppleVideo = HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitExitFullscreen?: () => void };

/** A film in full screen or in a little window of its own would stay in front of
 *  the lock, or be heard behind it. Voice messages go on, as they do with the
 *  screen switched off, and so does a call. */
function closeVideos(): void {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  if (document.pictureInPictureElement) void document.exitPictureInPicture?.().catch(() => undefined);
  for (const video of document.querySelectorAll<AppleVideo>("video")) {
    if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
    if (!video.muted && !video.closest("[data-lock-layer]")) video.pause();
  }
}

/** Lock at once. `tellOthers`: the other tabs of this browser as well. */
export function lockNow({ tellOthers = true } = {}): void {
  if (!isRunning || isAppLocked() || currentVault()?.state !== "open") return;
  // First out of sight, then the rest.
  showLocked(true);
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  closeVideos();
  useAuthStore().forgetKeysWhileLocked();
  void tellPlatform();
  if (tellOthers) localStorage.setItem(LOCK_SIGNAL_KEY, String(Date.now()));
}
