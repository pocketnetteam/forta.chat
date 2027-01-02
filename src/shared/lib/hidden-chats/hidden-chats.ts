/**
 * Chats the user has hidden. Kept per account and on this device only: neither
 * the server nor the user's other devices learn which ones they are.
 *
 * The separate PIN of an account has a list of its own. What the main PIN has
 * hidden does not exist under it at all (`absent`); what is hidden under it, the
 * main PIN finds among its own hidden chats.
 */
import { computed, shallowRef } from "vue";
import { currentVault, secretStorage, vaultRevision } from "@/shared/lib/vault";

const KEY_PREFIX = "forta-chat:hidden-chats:";
const NONE: ReadonlySet<string> = new Set();

/** A code starts like one of a phone (*#06#), so that it can be told from a
 *  search before a single letter of it is sent anywhere. */
export const CODE_PREFIX = "*";
export const CODE_MIN_LENGTH = 5;
export const CODE_MAX_LENGTH = 32;

/** What a notification of a hidden chat says: that there is a message, or nothing. */
export type HiddenNotifications = "hidden" | "none";

interface Folder {
  chats: string[];
  /** Typed into the search it opens the folder, which then has no row in the list. */
  code?: string;
  notifications?: "none";
}
interface Stored {
  v: 1;
  main: Folder;
  account: Folder;
}
export interface HiddenLists {
  hidden: ReadonlySet<string>;
  /** Under the separate PIN: hidden by the main one, and not to be mentioned. */
  absent: ReadonlySet<string>;
  notifications: HiddenNotifications;
}
const NOTHING_HIDDEN: HiddenLists = { hidden: NONE, absent: NONE, notifications: "hidden" };

const owner = shallowRef<string | null>(null);
const changes = shallowRef(0);

const isUnderSeparatePin = (): boolean => currentVault()?.scope === "account";
const ownFolder = (stored: Stored): Folder => (isUnderSeparatePin() ? stored.account : stored.main);

function parseFolder(raw: unknown): Folder {
  const { chats, code, notifications } = (raw ?? {}) as Partial<Record<keyof Folder, unknown>>;
  return {
    chats: Array.isArray(chats) ? chats.filter((id): id is string => typeof id === "string") : [],
    ...(typeof code === "string" && { code }),
    ...(notifications === "none" && { notifications }),
  };
}

function read(address: string): Stored {
  let raw: Partial<Stored> | null = null;
  try {
    raw = JSON.parse(secretStorage.getItem(KEY_PREFIX + address) ?? "null") as Partial<Stored> | null;
  } catch { /* damaged: nothing is known to be hidden */ }
  return { v: 1, main: parseFolder(raw?.main), account: parseFolder(raw?.account) };
}

const isUnused = ({ chats, code, notifications }: Folder): boolean => !chats.length && !code && !notifications;

function edit(change: (stored: Stored) => void): void {
  const address = owner.value;
  if (!address) return;
  const stored = read(address);
  change(stored);
  const key = KEY_PREFIX + address;
  if (isUnused(stored.main) && isUnused(stored.account)) secretStorage.removeItem(key);
  else secretStorage.setItem(key, JSON.stringify(stored));
  changes.value++;
  // Not after the usual moment: whoever hides a chat may close the app right away.
  void currentVault()?.flush().catch(() => undefined);
}

const setOf = (ids: string[]): ReadonlySet<string> => (ids.length ? new Set(ids) : NONE);

/** Of any account that is open under this PIN, for what is not on the screen. */
export function hiddenListsOf(address: string): HiddenLists {
  const stored = read(address);
  const { main, account } = stored;
  const notifications = ownFolder(stored).notifications ?? "hidden";
  if (!isUnderSeparatePin()) return { hidden: setOf([...main.chats, ...account.chats]), absent: NONE, notifications };
  const absent = main.chats.filter((id) => !account.chats.includes(id));
  return { hidden: setOf(account.chats), absent: setOf(absent), notifications };
}

/** Changes when a list was edited here or in another tab, and with the PIN. */
export const hiddenChatsRevision = computed(() => vaultRevision.value + changes.value);

const lists = computed<HiddenLists>(() => {
  void hiddenChatsRevision.value;
  return owner.value ? hiddenListsOf(owner.value) : NOTHING_HIDDEN;
});
const hidden = computed(() => lists.value.hidden);
const absent = computed(() => lists.value.absent);

export const isHiddenChat = (roomId: string): boolean => hidden.value.has(roomId);
/** Nothing may be said about it, not even that it is hidden. */
export const isAbsentChat = (roomId: string): boolean => absent.value.has(roomId);
/** Has no place in lists, search, counters and suggestions. */
export const isOutOfSight = (roomId: string): boolean => isHiddenChat(roomId) || isAbsentChat(roomId);

/** The same array when nothing is hidden: whoever depends on it is left alone. */
export const withoutHiddenChats = <T extends { id: string }>(rooms: T[]): T[] =>
  hidden.value.size || absent.value.size ? rooms.filter((room) => !isOutOfSight(room.id)) : rooms;

export const onlyHiddenChats = <T extends { id: string }>(rooms: T[]): T[] =>
  hidden.value.size ? rooms.filter((room) => isHiddenChat(room.id)) : [];

export const hiddenFolderSettings = computed(() => {
  void hiddenChatsRevision.value;
  return {
    code: (owner.value && ownFolder(read(owner.value)).code) || null,
    notifications: lists.value.notifications,
  };
});

export function hideChats(roomIds: string[]): void {
  edit((stored) => {
    const folder = ownFolder(stored);
    folder.chats.push(...roomIds.filter((id) => !isOutOfSight(id)));
  });
}

export function unhideChats(roomIds: string[]): void {
  const gone = new Set(roomIds);
  const keep = (folder: Folder): void => { folder.chats = folder.chats.filter((id) => !gone.has(id)); };
  edit((stored) => {
    keep(stored.account);
    if (!isUnderSeparatePin()) keep(stored.main);
  });
}

export function changeHiddenFolder(change: { code?: string | null; notifications?: HiddenNotifications }): void {
  edit((stored) => {
    const folder = ownFolder(stored);
    if (change.code !== undefined) folder.code = change.code ?? undefined;
    if (change.notifications) folder.notifications = change.notifications === "none" ? "none" : undefined;
  });
}

export const isLikeCode = (text: string): boolean => text.trimStart().startsWith(CODE_PREFIX);
export const isFolderCode = (text: string): boolean => {
  const { code } = hiddenFolderSettings.value;
  return code !== null && text.trim() === code;
};

/** Without a PIN the lists are plain entries, and the other tabs hear of them so. */
function onStorage(event: StorageEvent): void {
  if (event.key === null || event.key.startsWith(KEY_PREFIX)) changes.value++;
}

/** Whose chats are on the screen. */
export function bindHiddenChats(address: string | null): void {
  owner.value = address;
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage); // once, however often it is called
}
