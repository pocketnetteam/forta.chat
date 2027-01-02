import { defineStore } from "pinia";
import { shallowRef, triggerRef } from "vue";
import { createAppInitializer } from "@/app/providers/initializers/app-initializer";
import { ProfileLoader, PROFILE_LOADER_BATCH_ACTIVE } from "@/shared/lib/profile-loader";
import { PromisePool } from "@/shared/lib/promise-pool";
import { currentVault } from "@/shared/lib/vault";

import { isEmptyUserProfile } from "../lib/is-empty-profile";
import { normalizeUserKeys } from "../lib/normalize-user-keys";
import { mergeUserUpdate } from "./merge-user-update";
import type { User } from "./types";

/** Forta publishes 12 encryption public keys on the profile; fewer is incomplete. */
const REQUIRED_CRYPTO_KEYS = 12;

const NAMESPACE = "user";
const LS_KEY = "bastyon-chat-users";

/** How long a cached profile stays fresh before a *background* revalidation is
 *  scheduled (7 days). Peer profiles rarely change, so we revalidate lazily —
 *  the SDK's `userInfoLight` store (~14d TTL) usually satisfies the refetch
 *  from its own IndexedDB cache without hitting the network. */
const USER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How long an address the server twice returned no profile for is not re-requested. */
const MISSING_PROFILE_TTL_MS = 5 * 60 * 1000;
/** Pause after the first empty answer before asking again (may be a flaky node). */
const MISSING_PROFILE_RECHECK_MS = 30 * 1000;

/** Addresses the chain reports as deleted (`deleted: true` in getuserprofile).
 *  A deleted Bastyon account cannot be restored, so they are never asked again,
 *  across restarts too. Not account-specific: kept on logout. */
const DELETED_LS_KEY = "bastyon-chat-deleted-users";

function readDeletedUsers(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DELETED_LS_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === "string") : []);
  } catch {
    return new Set();
  }
}

function writeDeletedUsers(addresses: Set<string>): void {
  try {
    localStorage.setItem(DELETED_LS_KEY, JSON.stringify([...addresses]));
  } catch { /* storage blocked — asked again next start */ }
}

/** `unavailable`: the server could not be asked, so nothing is known. */
export type UserLookup = "found" | "missing" | "deleted" | "unavailable";

/** Shared app initializer instance for loading user profiles on demand */
let _appInit: ReturnType<typeof createAppInitializer> | null = null;
function getAppInit() {
  if (!_appInit) _appInit = createAppInitializer();
  return _appInit;
}

/**
 * Unified in-flight request deduplication.
 * Replaces the old `pendingLoads` Map — all profile loading paths
 * (loadUserIfMissing, loadUsersBatch, enqueueProfiles) now share
 * a single pool, eliminating race conditions between them.
 */
const profilePool = new PromisePool<void>();

/** How long profile changes are collected before they are stored. The record is
 *  written as a whole (over a megabyte for a thousand people), and profiles
 *  load in batches of 30: storing after each one held the main thread about
 *  once a second for as long as the names of a big account came in. Nothing is
 *  lost with a write that never happens: the SDK's own store has the profiles. */
const CACHE_WRITE_DELAY_MS = 10_000;

/** The record holds the contacts of every account. Under the PIN of a single
 *  account the search would offer those of the others, and there must be no sign
 *  of them: there the profiles come from the SDK's own store instead. */
const isCacheOffLimits = (): boolean => currentVault()?.scope === "account";

let _cacheTimer: ReturnType<typeof setTimeout> | null = null;
let _usersToCache: Record<string, User> | null = null;

function writeUsersCache(): void {
  if (_cacheTimer) clearTimeout(_cacheTimer);
  _cacheTimer = null;
  const usersRecord = _usersToCache;
  _usersToCache = null;
  if (!usersRecord) return;
  try {
    // Never persist empty-name rows — they poison registration / peer lookups.
    const toStore: Record<string, User> = {};
    for (const [addr, user] of Object.entries(usersRecord)) {
      if (!isEmptyUserProfile(user)) toStore[addr] = user;
    }
    localStorage.setItem(LS_KEY, JSON.stringify(toStore));
  } catch { /* quota exceeded — ignore */ }
}

/** Store the profiles soon, or as soon as the app is out of sight. */
function scheduleUsersCache(usersRecord: Record<string, User>): void {
  if (isCacheOffLimits()) return;
  _usersToCache = usersRecord;
  _cacheTimer ??= setTimeout(writeUsersCache, CACHE_WRITE_DELAY_MS);
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") writeUsersCache();
  });
}

/** Restore users from localStorage (synchronous). Empty-name rows are dropped. */
function readCachedUsers(): Record<string, User> {
  if (isCacheOffLimits()) return {};
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, User>;
    const kept: Record<string, User> = {};
    let removed = 0;
    for (const [addr, user] of Object.entries(parsed)) {
      if (isEmptyUserProfile(user)) {
        removed++;
        continue;
      }
      kept[addr] = user;
    }
    if (removed > 0) {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(kept));
      } catch { /* ignore */ }
    }
    return kept;
  } catch {
    return {};
  }
}

/** Apply a fetched profile only when it has a real name; never cache empties. */
function applyFetchedProfile(address: string, usersMap: Record<string, User>, userData: {
  name?: string;
  about?: string;
  image?: string;
  site?: string;
  language?: string;
  keys?: unknown;
  id?: number | string;
  k?: unknown;
}): boolean {
  const keys = normalizeUserKeys(userData.keys ?? userData.k);
  const next = mergeUserUpdate(usersMap[address], {
    address,
    name: userData.name ?? "",
    about: userData.about ?? "",
    image: userData.image ?? "",
    site: userData.site ?? "",
    language: userData.language ?? "",
    keys: keys.length > 0 ? keys : undefined,
    id: userData.id,
  });
  if (isEmptyUserProfile(next)) {
    // Drop any previously cached empty stub for this address.
    if (usersMap[address] && isEmptyUserProfile(usersMap[address])) {
      delete usersMap[address];
      return true;
    }
    return false;
  }
  usersMap[address] = next;
  return true;
}

export const useUserStore = defineStore(NAMESPACE, () => {
  // Restore from localStorage synchronously on store creation
  const cached = readCachedUsers();
  const users = shallowRef<Record<string, User>>(cached);

  // Coalesce rapid triggerRef calls into a single reactive notification.
  // During first load, loadUsersBatch fires 10-13 times in quick succession —
  // each triggerRef causes a full Vue re-render cascade (~370ms long task).
  // This debounce collapses them into 1 trigger, eliminating the 2-minute freeze.
  // When ProfileLoader batch is active, skip entirely — the onFlushComplete
  // callback fires a single triggerRef after ALL batches complete.
  // Addresses the server ANSWERED with no usable profile (unregistered,
  // deleted, empty name). Neither the SDK nor this store caches empty
  // profiles, so every caller refetched them — and the sidebar asks for all
  // rooms' members on every list change, so one such peer cost a
  // getuserprofile per new message. Network errors are not recorded, and a
  // single empty answer only buys a short pause: a flaky node can answer
  // without the row, and a real user's name must not vanish for minutes.
  const missingProfiles = new Map<string, { emptyAnswers: number; at: number }>();
  // Only an explicit `deleted: true` from the chain lands here. An address that
  // is not registered yet (e.g. our own account mid-registration) has no row at
  // all, so it stays on the short missingProfiles pause above and never here.
  const deletedProfiles = readDeletedUsers();
  const isProfileMissing = (address: string): boolean => {
    if (deletedProfiles.has(address)) return true;
    const entry = missingProfiles.get(address);
    if (!entry) return false;
    const ttl = entry.emptyAnswers >= 2 ? MISSING_PROFILE_TTL_MS : MISSING_PROFILE_RECHECK_MS;
    return Date.now() - entry.at < ttl;
  };
  /** Record the server's answer for an address after a successful load. */
  const noteLoadResult = (address: string, userData: { name?: string } | null | undefined) => {
    if (!isEmptyUserProfile(userData)) {
      missingProfiles.delete(address);
      return;
    }
    // The SDK drops nameless rows, so `deleted` survives only in the raw row.
    if (getAppInit().getRawUserProfile(address)?.deleted === true) {
      missingProfiles.delete(address);
      if (!deletedProfiles.has(address)) {
        deletedProfiles.add(address);
        writeDeletedUsers(deletedProfiles);
      }
      return;
    }
    const emptyAnswers = (missingProfiles.get(address)?.emptyAnswers ?? 0) + 1;
    missingProfiles.set(address, { emptyAnswers, at: Date.now() });
  };

  let _triggerTimer: ReturnType<typeof setTimeout> | null = null;
  // A ProfileLoader flush that changed nothing must not notify: the sidebar's
  // room list depends on `users` and re-enqueues the addresses it still lacks,
  // so an unconditional trigger looped forever on profiles the server has
  // none for — a re-render plus a full localStorage rewrite every ~0.5s.
  let _flushDirty = false;
  function debouncedTrigger(): void {
    if (PROFILE_LOADER_BATCH_ACTIVE.active) {
      _flushDirty = true; // onFlushComplete delivers it once the batch ends
      return;
    }
    if (_triggerTimer) return; // already scheduled
    _triggerTimer = setTimeout(() => {
      _triggerTimer = null;
      triggerRef(users);
    }, 100);
  }

  const getUser = (address: string): User | undefined => {
    return users.value[address];
  };

  /** Complete encryption identity from the display cache (offline peer-keys fallback). */
  const getCryptoIdentity = (
    address: string,
  ): { keys: string[]; id?: number | string } | null => {
    const u = users.value[address];
    if (!u?.keys || u.keys.length < REQUIRED_CRYPTO_KEYS) return null;
    return { keys: u.keys, id: u.id };
  };

  /**
   * Persist Forta encryption keys next to name/image after a successful
   * getuserprofile / pcrypto resolve. No-ops when there is no display name
   * yet (empty-name rows are never cached).
   */
  const upsertCryptoKeys = (
    address: string,
    keys: string[],
    meta?: { id?: number | string; name?: string },
  ): void => {
    if (!address || keys.length < REQUIRED_CRYPTO_KEYS) return;
    const prev = users.value[address];
    const name = (meta?.name?.trim() || prev?.name || "").trim();
    if (!name) return;
    users.value[address] = mergeUserUpdate(prev, {
      address,
      name,
      keys,
      id: meta?.id,
      image: prev?.image,
      about: prev?.about,
      site: prev?.site,
      language: prev?.language,
    });
    debouncedTrigger();
    scheduleUsersCache(users.value);
  };

  const setUser = (address: string, user: User) => {
    if (isEmptyUserProfile(user)) {
      // Never cache an empty profile; drop a stale empty stub if present.
      if (users.value[address]) {
        delete users.value[address];
        triggerRef(users);
        scheduleUsersCache(users.value);
      }
      return;
    }
    users.value[address] = user;
    triggerRef(users); // immediate — single user updates are rare and should be instant
    scheduleUsersCache(users.value);
  };

  const setUsers = (userList: User[]) => {
    let changed = false;
    for (const user of userList) {
      if (isEmptyUserProfile(user)) {
        if (users.value[user.address]) {
          delete users.value[user.address];
          changed = true;
        }
        continue;
      }
      users.value[user.address] = user;
      changed = true;
    }
    if (!changed) return;
    debouncedTrigger();
    scheduleUsersCache(users.value);
  };

  /** Load a single user profile. Deduplicated via PromisePool — 140 concurrent
   *  calls for the same address produce exactly 1 network request.
   *  STALE-WHILE-REVALIDATE: stale profiles with a name trigger background
   *  revalidation without blocking — the UI always has data to show. */
  const loadUserIfMissing = (address: string): void => {
    if (!address) return;
    const cached = users.value[address];
    if (cached && cached.name) {
      // Has real name — check if stale and schedule background revalidation.
      // Missing cachedAt (legacy rows) counts as stale so a post-upgrade pass
      // can fill encryption keys next to name/image.
      const stale = !cached.cachedAt || Date.now() - cached.cachedAt > USER_TTL_MS;
      if (stale) {
        _scheduleBackgroundRevalidation([address]);
      }
      return;
    }
    // Empty stubs are not kept in cache — fetch, unless the server just said
    // there is no profile.
    if (isProfileMissing(address)) return;
    if (profilePool.has(address)) return;

    profilePool.dedupe(address, async () => {
      try {
        const appInit = getAppInit();
        await appInit.initApi();
        // Peer profiles use the LIGHT store (userInfoLight): lighter RPC
        // payload and a long-lived SDK cache (~14d) vs the 10-minute
        // userInfoFull store reserved for the logged-in account.
        await appInit.loadUsersInfo([address]);
        const userData = appInit.getUserData(address);
        noteLoadResult(address, userData);
        if (userData && applyFetchedProfile(address, users.value, userData)) {
          debouncedTrigger();
          scheduleUsersCache(users.value);
        }
      } catch {
        // Silently fail — user will see address as fallback
      }
    }).catch(() => {});
  };

  /** Batch-load user profiles. Uses PromisePool.dedupeBatch to register
   *  all addresses SYNCHRONOUSLY before any await — closing the race window
   *  that existed between filter() and pendingLoads.set() in the old code.
   *
   *  STALE-WHILE-REVALIDATE: profiles with a name are returned from cache
   *  immediately (no blocking). If they're older than USER_TTL_MS, a background
   *  revalidation is queued — but the UI never sees a blank/loading state. */
  const loadUsersBatch = async (addresses: string[]): Promise<void> => {
    const now = Date.now();
    const toLoad: string[] = [];
    const toRevalidate: string[] = [];

    for (const a of addresses) {
      if (!a) continue;
      const cached = users.value[a];
      if (!cached || isEmptyUserProfile(cached)) {
        if (isProfileMissing(a)) continue; // server just said there is none
        toLoad.push(a); // not cached / empty — must fetch
      } else if (cached.cachedAt && now - cached.cachedAt > USER_TTL_MS) {
        toRevalidate.push(a); // has data but stale — revalidate in background
      }
    }

    // Background revalidation: fire-and-forget, never blocks UI.
    // _scheduleBackgroundRevalidation applies its own REVALIDATE_CAP internally.
    if (toRevalidate.length > 0) {
      _scheduleBackgroundRevalidation(toRevalidate);
    }

    if (toLoad.length === 0) return;

    await profilePool.dedupeBatch(toLoad, async (uncached) => {
      try {
        const appInit = getAppInit();
        await appInit.initApi();
        // LIGHT store: peer profiles are cached long-term in the SDK
        // (userInfoLight), unlike the logged-in account (userInfoFull, 10min).
        await appInit.loadUsersInfo(uncached);
        let updated = false;
        for (const addr of uncached) {
          const userData = appInit.getUserData(addr);
          noteLoadResult(addr, userData);
          if (userData && applyFetchedProfile(addr, users.value, userData)) {
            updated = true;
          }
        }
        if (updated) {
          debouncedTrigger();
          scheduleUsersCache(users.value);
        }
      } catch (e) {
        console.warn("[UserStore] loadUsersBatch failed:", e);
      }
    });
  };

  /** Is there an account with this address? For somebody who waits for the answer:
   *  asks the server now, also when it had none a moment ago, and says so when
   *  nobody could be asked. */
  const lookUpUser = async (address: string): Promise<UserLookup> => {
    if (!isEmptyUserProfile(users.value[address])) {
      loadUserIfMissing(address); // refreshed in the background when it is old
      return "found";
    }
    if (deletedProfiles.has(address)) return "deleted";
    try {
      const appInit = getAppInit();
      await appInit.initApi();
      await appInit.loadUsersInfo([address], { update: true, requireVerified: true });
      const userData = appInit.getUserData(address);
      noteLoadResult(address, userData);
      if (userData && applyFetchedProfile(address, users.value, userData)) {
        triggerRef(users);
        scheduleUsersCache(users.value);
        return "found";
      }
      return deletedProfiles.has(address) ? "deleted" : "missing";
    } catch (e) {
      console.warn("[UserStore] lookUpUser failed:", e);
      return "unavailable";
    }
  };

  /** Max stale addresses to revalidate in one cycle.
   *  Stale profiles already have names visible in UI — revalidation is cosmetic.
   *  Cap prevents network saturation when 500+ profiles expire simultaneously
   *  (e.g. app reopened after the TTL elapsed). Excess addresses are silently dropped
   *  and will be picked up by the periodic refreshStaleUsers cycle. */
  const REVALIDATE_CAP = 50;

  /** Debounced background revalidation — collects stale addresses and
   *  processes them in a single batch after a short delay. This prevents
   *  100+ individual network requests when opening the room list. */
  let _revalidateTimer: ReturnType<typeof setTimeout> | null = null;
  let _revalidateQueue = new Set<string>();

  function _scheduleBackgroundRevalidation(addresses: string[]) {
    for (const a of addresses) {
      // Hard cap: drop excess stale addresses (UI already shows cached name).
      // refreshStaleUsers will catch them in the next refresh cycle.
      if (_revalidateQueue.size >= REVALIDATE_CAP) break;
      _revalidateQueue.add(a);
    }
    if (_revalidateTimer) return; // already scheduled

    _revalidateTimer = setTimeout(async () => {
      _revalidateTimer = null;
      const batch = [..._revalidateQueue];
      _revalidateQueue = new Set();
      if (batch.length === 0) return;

      // Process in chunks of 10 with yielding — same as refreshStaleUsers
      const BATCH = 10;
      for (let i = 0; i < batch.length; i += BATCH) {
        const chunk = batch.slice(i, i + BATCH);
        try {
          const appInit = getAppInit();
          await appInit.initApi();
          await appInit.loadUsersInfo(chunk);
          let updated = false;
          for (const addr of chunk) {
            const userData = appInit.getUserData(addr);
            if (userData && applyFetchedProfile(addr, users.value, userData)) {
              updated = true;
            }
          }
          if (updated) {
            debouncedTrigger();
            scheduleUsersCache(users.value);
          }
        } catch (e) {
          console.warn("[UserStore] background profile revalidation failed:", e);
          // Network issue — stale profiles remain visible, retry on next cycle
        }
        if (i + BATCH < batch.length) {
          await new Promise(r => setTimeout(r, 500));
        }
      }
    }, 200); // 200ms debounce — coalesce concurrent loadUsersBatch calls
  }

  /** DataLoader-style profile loading: collects all requests within a microtick
   *  into batches of 30, with yielding between batches for UI responsiveness.
   *  Use this instead of calling loadUsersBatch directly from hot paths.
   *  onFlushComplete triggers a single reactive update after ALL batches complete. */
  const profileLoader = new ProfileLoader(
    (addrs) => loadUsersBatch(addrs),
    () => {
      if (!_flushDirty) return;
      _flushDirty = false;
      // Single triggerRef after all batches instead of N intermediate ones
      if (_triggerTimer) { clearTimeout(_triggerTimer); _triggerTimer = null; }
      triggerRef(users);
      scheduleUsersCache(users.value);
    },
  );
  const enqueueProfiles = (addresses: string[]) => profileLoader.load(addresses);

  /** Background-refresh stale profiles without blocking UI.
   *  Processes in small batches with delays so the user never notices. */
  const refreshStaleUsers = async () => {
    const now = Date.now();
    const stale = Object.keys(users.value).filter(addr => {
      const u = users.value[addr];
      return !u.cachedAt || now - u.cachedAt > USER_TTL_MS;
    });
    if (stale.length === 0) return;

    const BATCH = 10;
    for (let i = 0; i < stale.length; i += BATCH) {
      const batch = stale.slice(i, i + BATCH);
      try {
        const appInit = getAppInit();
        await appInit.initApi();
        await appInit.loadUsersInfo(batch);
        let updated = false;
        for (const addr of batch) {
          const userData = appInit.getUserData(addr);
          if (userData && applyFetchedProfile(addr, users.value, userData)) {
            updated = true;
          }
        }
        if (updated) {
          debouncedTrigger();
          scheduleUsersCache(users.value);
        }
      } catch (e) {
        console.warn("[UserStore] refreshStaleUsers failed:", e);
        // Network issue — skip, will retry next cycle
      }
      // Yield between batches so we don't block anything
      if (i + BATCH < stale.length) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  };

  // Schedule background refresh shortly after startup, then periodically
  let _refreshTimer: ReturnType<typeof setInterval> | null = null;
  const startBackgroundRefresh = () => {
    // Initial refresh after 30s to let the app settle
    setTimeout(() => {
      refreshStaleUsers();
      // Then repeat on the profile TTL cadence (USER_TTL_MS)
      _refreshTimer = setInterval(refreshStaleUsers, USER_TTL_MS);
    }, 30_000);
  };

  startBackgroundRefresh();

  const cleanup = () => {
    users.value = {};
    triggerRef(users);
    if (_triggerTimer) { clearTimeout(_triggerTimer); _triggerTimer = null; }
    _flushDirty = false;
    if (_cacheTimer) { clearTimeout(_cacheTimer); _cacheTimer = null; }
    _usersToCache = null;
    if (_refreshTimer) { clearInterval(_refreshTimer); _refreshTimer = null; }
    if (_revalidateTimer) { clearTimeout(_revalidateTimer); _revalidateTimer = null; }
    _revalidateQueue = new Set();
    missingProfiles.clear();
    if (!isCacheOffLimits()) localStorage.removeItem(LS_KEY);
  };

  return {
    cleanup,
    enqueueProfiles,
    getCryptoIdentity,
    getUser,
    loadUserIfMissing,
    loadUsersBatch,
    lookUpUser,
    setUser,
    setUsers,
    upsertCryptoKeys,
    users
  };
});
