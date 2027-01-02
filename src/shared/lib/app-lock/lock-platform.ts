/**
 * What the lock gets from the system under it. Android has a hardware key, a
 * clock nobody can set, memory that outlives the page, and it can replace the
 * files of the page. The desktop app has the last two of these, a browser none.
 */
import { closeNotifications } from "@/shared/lib/notifications/web-notifier";
import { getElectronAPI, isAndroid, isElectron } from "@/shared/lib/platform";
import {
  fromBase64,
  importAesKey,
  KEY_BYTES,
  openJson,
  randomBytes,
  sealJson,
  toBase64,
} from "@/shared/lib/vault/crypto";
import { DeviceKeyLostError, noDeviceKey, type DeviceKey } from "@/shared/lib/vault/device-key";
import { parseAttempts, webAttemptStore, type AttemptStore } from "./attempts";
import { AppLock, type NativeLockState } from "./lock-plugin";

export interface LockPlatform {
  /** For a new vault, the best one first. */
  deviceKeys: DeviceKey[];
  attempts: AttemptStore;
  setState(state: NativeLockState): Promise<void>;
  /** How long the app was left, in milliseconds, 0 if it was not; null: the page
   *  has to measure by itself. */
  away(): Promise<number | null>;
  uncover(): Promise<void>;
  /** Somebody has accepted a call that the app can only answer once it is open. */
  isCallWaiting(): Promise<boolean>;
  /** Carry the opened keys over a restart of the page, in memory. False when
   *  there is no safe place: the PIN has to be entered again. */
  putTicket(ticket: string): Promise<boolean>;
  takeTicket(): Promise<string | null>;
  /** Where the files of localStorage can be replaced at the next start: ask for
   *  it. False: not any more (see features/app-lock/model/storage-renewal.ts). */
  renewStorage?(): Promise<boolean>;
  /** False: the page has to delete its data by itself. */
  erase(): Promise<boolean>;
}

const keystoreKey: DeviceKey = {
  binding: "android-keystore",
  create: () => AppLock.createKey(),
  async derive(id, challenge, rounds) {
    try {
      const { data } = await AppLock.derive({ id, data: toBase64(challenge), rounds });
      return fromBase64(data);
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "KEY_LOST") throw new DeviceKeyLostError();
      throw error;
    }
  },
  keepOnly: (id) => AppLock.keepOnlyKey({ id }),
};

/** Debug builds of Capacitor write what crosses the bridge into the log. The
 *  keys in a ticket cross it encrypted; what opens them stays with the page. */
const TICKET_KEY = "forta-chat:ticket-key";
const TICKET_CONTEXT = "forta-lock/ticket";

async function putSealedTicket(ticket: string): Promise<boolean> {
  const key = randomBytes(KEY_BYTES);
  const sealed = await sealJson(await importAesKey(key), ticket, TICKET_CONTEXT);
  sessionStorage.setItem(TICKET_KEY, toBase64(key));
  await AppLock.putTicket({ ticket: sealed });
  return true;
}

async function takeSealedTicket(): Promise<string | null> {
  const key = sessionStorage.getItem(TICKET_KEY);
  sessionStorage.removeItem(TICKET_KEY);
  const { ticket } = await AppLock.takeTicket();
  return key && ticket ? openJson<string>(await importAesKey(fromBase64(key)), ticket, TICKET_CONTEXT) : null;
}

const android: LockPlatform = {
  deviceKeys: [keystoreKey, noDeviceKey],
  attempts: {
    clock: () => AppLock.clock(),
    read: async () => parseAttempts((await AppLock.readTries()).tries),
    write: (state) => AppLock.writeTries({ tries: state && JSON.stringify(state) }),
  },
  setState: async (state) => {
    await AppLock.setState(state);
  },
  away: async () => (await AppLock.away()).ms,
  uncover: () => AppLock.uncover(),
  isCallWaiting: async () => (await AppLock.isCallWaiting()).waiting,
  putTicket: putSealedTicket,
  takeTicket: takeSealedTicket,
  renewStorage: async () => (await AppLock.renewStorage()).accepted,
  erase: async () => {
    await AppLock.erase();
    return true;
  },
};

const browser: LockPlatform = {
  deviceKeys: [noDeviceKey],
  attempts: webAttemptStore,
  setState: async ({ locked, notifications }) => {
    if (locked && notifications !== "full") closeNotifications();
  },
  away: async () => null,
  uncover: async () => undefined,
  isCallWaiting: async () => false,
  putTicket: async () => false,
  takeTicket: async () => null,
  erase: async () => false,
};

/** Of its own it has the main process: memory, and the files of the page. */
const desktop: LockPlatform = {
  ...browser,
  setState: async (state) => {
    await browser.setState(state);
    await getElectronAPI()?.setLockState?.({ pin: state.pin, locked: state.locked });
  },
  putTicket: async (ticket) => (await getElectronAPI()?.putLockTicket?.(ticket)) ?? false,
  takeTicket: async () => (await getElectronAPI()?.takeLockTicket?.()) ?? null,
  renewStorage: async () => (await getElectronAPI()?.renewStorage?.()) ?? false,
  erase: async () => (await getElectronAPI()?.eraseStorage?.()) ?? false,
};

export const lockPlatform: LockPlatform = isAndroid ? android : isElectron ? desktop : browser;
