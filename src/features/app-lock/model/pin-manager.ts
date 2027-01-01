/**
 * Setting, changing and removing PINs. Everything that takes a PIN goes through
 * the same counter as the lock screen.
 */
import { useAuthStore } from "@/entities/auth";
import { carryMnemonic } from "@/entities/auth/lib/mnemonic-storage";
import { useChatStore } from "@/entities/chat";
import { lockPlatform } from "@/shared/lib/app-lock/lock-platform";
import { currentVault, setCurrentVault, touchVault, vaultDisk } from "@/shared/lib/vault";
import { createVault } from "@/shared/lib/vault/migration";
import type { PinChangeResult, Vault } from "@/shared/lib/vault/vault";
import { dropEmptyVault, dropVault, pinAttempts, tellPlatform } from "./app-lock";
import { renewStorage } from "./storage-renewal";

export type PinChange =
  | { kind: "done" }
  | { kind: "wrong"; waitMs: number }
  | { kind: "wait"; waitMs: number }
  /** The new PIN is already the PIN of something else. */
  | { kind: "taken" };

const DRAFT_PREFIX = "bastyon-chat:draft:";

function openVault(): Vault {
  const vault = currentVault();
  if (vault?.state !== "open") throw new Error("The vault is not open");
  return vault;
}

/** Drafts are filed under their room; only rooms of the open account can be told apart. */
const roomOwner = (draftKey: string, active: string | null): string | null => {
  const roomId = draftKey.slice(DRAFT_PREFIX.length);
  return useChatStore().rooms.some((room) => room.id === roomId) ? active : null;
};

/** Throws, with everything as before, when the vault could not be made or written. */
export async function setFirstPin(pin: string): Promise<void> {
  const authStore = useAuthStore();
  if (authStore.registrationPending) throw new Error("A registration is running");
  await carryMnemonic(() =>
    createVault({ pin, disk: vaultDisk, devices: lockPlatform.deviceKeys, roomOwner }, setCurrentVault));
  authStore.syncSessionsFromStorage();
  await tellPlatform();
  await renewStorage();
}

async function counted(
  pin: string,
  change: (vault: Vault) => Promise<PinChangeResult | boolean>,
): Promise<PinChange> {
  const vault = openVault();
  const waitMs = await pinAttempts.wait();
  if (waitMs > 0) return { kind: "wait", waitMs };
  const attempt = await pinAttempts.begin();
  let result: PinChangeResult | boolean;
  try {
    result = pin ? await change(vault) : false;
  } catch (error) {
    // The PIN was right, what it was for has failed.
    await attempt.passed();
    throw error;
  }
  if (result === "wrong-pin" || result === false) return { kind: "wrong", waitMs: await pinAttempts.wait() };
  if (result === "pin-taken") {
    // Under the separate PIN this would tell the main one to whoever tries
    // enough new PINs: it counts like a wrong entry.
    if (vault.scope === "main") await attempt.passed();
    return { kind: "taken" };
  }
  await attempt.passed();
  return { kind: "done" };
}

export const checkPin = (pin: string): Promise<PinChange> => counted(pin, (vault) => vault.checkPin(pin));

export const changePin = (pin: string, next: string): Promise<PinChange> =>
  counted(pin, (vault) => vault.changePin(pin, next));

export async function setAccountPin(mainPin: string, address: string, pin: string): Promise<PinChange> {
  return followVault(await counted(mainPin, (vault) => vault.setSeparatePin(mainPin, address, pin)));
}

export async function removeAccountPin(mainPin: string): Promise<PinChange> {
  return followVault(await counted(mainPin, (vault) => vault.removeSeparatePin(mainPin)));
}

/** Which account the separate PIN opens has changed. */
function followVault(change: PinChange): PinChange {
  if (change.kind === "done") {
    useAuthStore().syncSessionsFromStorage();
    touchVault();
  }
  return change;
}

/** Remove the PIN: the secrets go back to where they are without one. */
export async function turnPinOff(pin: string): Promise<PinChange> {
  const checked = await checkPin(pin);
  if (checked.kind === "done") await dissolve();
  return checked;
}

async function dissolve(): Promise<void> {
  try {
    await dropVault(openVault());
  } catch (error) {
    // The plain copies were taken back, but the files have seen them.
    void renewStorage();
    throw error;
  }
  useAuthStore().syncSessionsFromStorage();
  await tellPlatform();
}

/** The last account has signed out: there is nothing left to lock. The separate
 *  PIN cannot tell whether it is the last one, so there the PIN stays. */
export async function dropPinWithoutAccounts(): Promise<void> {
  const vault = currentVault();
  if (vault?.state !== "open" || vault.scope !== "main" || vault.accounts().length > 0) return;
  // Signed in in another tab meanwhile: this one starts with that account.
  if (!(await dropEmptyVault(vault))) return location.reload();
  useAuthStore().syncSessionsFromStorage();
  await tellPlatform();
  // Old copies of the vault, wherever they are, open with nothing from now on.
  await lockPlatform.deviceKeys[0].keepOnly(null).catch(() => undefined);
}
