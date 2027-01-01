import { ref } from "vue";
import { createAppInitializer } from "@/app/providers/initializers/app-initializer";
import { useUserStore } from "@/entities/user";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import { hexDecode } from "@/shared/lib/matrix/functions";
import { isChatDbReady, getChatDb, type CachedSearchUser } from "@/shared/lib/local-db";
import type { TranslationKey } from "@/shared/lib/i18n";
import { BASTYON_ADDRESS_RE } from "@/shared/lib/parse-invite-url";
import { isAbsentChat, isLikeCode } from "@/shared/lib/hidden-chats";
import { createDirectRoom, inviteAgain, putOnList, waitForDirectRooms } from "./direct-room";

import type { User } from "@/entities/user";

let _appInit: ReturnType<typeof createAppInitializer> | null = null;
function getAppInit() {
  if (!_appInit) _appInit = createAppInitializer();
  return _appInit;
}

// Bastyon address shape is the canonical `BASTYON_ADDRESS_RE` imported above.
// Same regex also validates `ref=` in invite deep-links — keep one source of truth.

/** Turn a Matrix user directory result into a local User shape.
 *  Matrix user_id format: @<hex-address>:<server>. We decode the hex back
 *  to a Bastyon address using the shared `hexDecode` (which mirrors
 *  `hexEncode`'s 0x350 offset), then validate against the Bastyon shape. */
function normalizeMatrixDirectoryUser(
  entry: { user_id: string; display_name?: string; avatar_url?: string },
  mxcToHttp: (mxcUrl: string) => string | null,
): { address: string; name: string; image: string } | null {
  // Extract hex localpart from @<localpart>:<server>
  const m = /^@([^:]+):/.exec(entry.user_id);
  if (!m) return null;
  const hex = m[1].toLowerCase();
  // Cap raw hex length: a valid Bastyon-encoded localpart is at most ~80 hex
  // chars (40 bytes). Refuse anything larger to avoid unbounded allocation.
  if (!hex || hex.length > 80 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;

  let address: string;
  try {
    address = hexDecode(hex);
  } catch {
    return null;
  }
  if (!BASTYON_ADDRESS_RE.test(address)) return null;

  return {
    address,
    name: entry.display_name && entry.display_name !== entry.user_id ? entry.display_name : address,
    // The directory returns a raw mxc:// content URI, not a fetchable HTTP URL.
    image: entry.avatar_url ? mxcToHttp(entry.avatar_url) ?? "" : "",
  };
}

function dedupeByAddress<T extends { address: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item.address) continue;
    const key = item.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function useContacts() {
  const userStore = useUserStore();
  const authStore = useAuthStore();
  const chatStore = useChatStore();
  const searchQuery = ref("");
  const searchResults = ref<User[]>([]);
  const isSearching = ref(false);
  const isCreatingRoom = ref(false);
  /** i18n key for the last search failure (null on success). UI reads this to
   *  localize user-facing errors instead of surfacing raw SDK strings such as
   *  "Невозможно разыскать идентификатор". */
  const searchError = ref<TranslationKey | null>(null);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Monotonic counter — every searchUsers() call grabs the next value and
   *  compares it to this ref before writing results. Stale (older) calls are
   *  discarded so fast typing can't race an older result over a newer one. */
  let searchSeq = 0;

  const toUser = (u: { address: string; name: string; image?: string }): User => ({
    address: u.address,
    name: u.name || u.address,
    about: "",
    image: u.image ?? "",
    site: "",
    language: "",
  });

  const searchUsers = async (query: string) => {
    // The secret code of the hidden chats, or a try at it, goes to no server and into no cache.
    const trimmed = isLikeCode(query) ? "" : query.trim();
    const mySeq = ++searchSeq;
    /** Only the latest call is allowed to mutate shared refs. */
    const isLatest = () => mySeq === searchSeq;

    if (!trimmed) {
      if (!isLatest()) return;
      searchResults.value = [];
      searchError.value = null;
      isSearching.value = false; // the call this one replaces does not say so any more
      return;
    }

    const myAddress = authStore.address ?? "";
    if (isLatest()) {
      searchError.value = null;
      isSearching.value = true;
    }

    try {
      // 1) Dexie TTL cache — instant re-display for a recently-seen query.
      let cached: CachedSearchUser[] = [];
      if (isChatDbReady()) {
        try {
          const row = await getChatDb().searchCache.get(trimmed);
          cached = row ?? [];
        } catch {
          cached = [];
        }
      }
      // Show cached results immediately so the user sees *something* while the
      // background tiers finish. These will be merged with tier 2/3/4 below.
      if (cached.length > 0 && isLatest()) {
        searchResults.value = cached
          .filter(u => u.address !== myAddress)
          .map(toUser);
      }

      // 2) Bastyon RPC — canonical Pocketnet search. On web this may fail with
      //    CORS; we still fall through to Matrix user_directory below.
      let rpcResults: Array<{ address: string; name: string; image: string }> = [];
      try {
        rpcResults = await getAppInit().searchUsers(trimmed);
      } catch (rpcErr) {
        console.warn("[useContacts] Bastyon RPC searchUsers failed, falling back:", rpcErr);
      }

      // 3) Matrix user_directory fallback — works whenever Matrix is online.
      let matrixResults: Array<{ address: string; name: string; image: string }> = [];
      const matrixService = getMatrixClientService();
      if (matrixService.isReady()) {
        try {
          const resp = await matrixService.searchUserDirectory(trimmed, 20);
          matrixResults = resp.results
            .map(entry => normalizeMatrixDirectoryUser(entry, url => matrixService.mxcToHttp(url)))
            .filter((u): u is { address: string; name: string; image: string } => u !== null);
        } catch (mErr) {
          console.warn("[useContacts] Matrix user_directory fallback failed:", mErr);
        }
      }

      // If a newer searchUsers() has started while we were awaiting RPC/Matrix,
      // bail out without touching shared refs — its results will replace ours.
      if (!isLatest()) return;

      // 4) Local user store — previously-seen users (case-insensitive match on
      //    name or address). Matches the original fallback behaviour.
      const q = trimmed.toLowerCase();
      const localResults = Object.values(userStore.users)
        .filter(u =>
          u.address !== myAddress &&
          ((u.name ?? "").toLowerCase().includes(q) ||
           u.address.toLowerCase().includes(q))
        )
        .map(u => ({ address: u.address, name: u.name || u.address, image: u.image ?? "" }));

      // 5) Merge, dedupe by address, filter self. Fresh tiers win over cached
      //    (cache last) so renames/avatar updates from a new RPC call land.
      const merged = dedupeByAddress([...rpcResults, ...matrixResults, ...localResults, ...cached.map(c => ({ address: c.address, name: c.name, image: c.image ?? "" }))])
        .filter(u => u.address && u.address !== myAddress);

      searchResults.value = merged.map(toUser);

      // Cache found users in user store so subsequent local lookups succeed.
      for (const user of searchResults.value) {
        userStore.setUser(user.address, user);
      }

      // Persist to Dexie cache for 1h TTL reuse.
      if (isChatDbReady() && merged.length > 0) {
        try {
          await getChatDb().searchCache.put(
            trimmed,
            merged.map(u => ({ address: u.address, name: u.name, image: u.image })),
          );
        } catch {
          // cache write failure is non-fatal
        }
      }

      if (searchResults.value.length === 0) {
        // If all three tiers returned nothing, surface a localizable "not found"
        // signal instead of whatever raw string the SDK may have produced.
        searchError.value = "search.userNotFound";
      }
    } catch (e) {
      console.error("[useContacts] searchUsers failed:", e);
      if (!isLatest()) return;
      // Last-resort: serve cached user-store matches and surface a service-unavailable key.
      const q = trimmed.toLowerCase();
      const localMatches = Object.values(userStore.users)
        .filter(user =>
          user.address !== myAddress &&
          ((user.name ?? "").toLowerCase().includes(q) ||
           user.address.toLowerCase().includes(q))
        );
      searchResults.value = localMatches;
      // Always surface the remote failure as a service-unavailable signal —
      // local matches alone don't indicate the remote search succeeded.
      searchError.value = "search.serviceUnavailable";
    } finally {
      if (isLatest()) isSearching.value = false;
    }
  };

  const debouncedSearch = (query: string) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => searchUsers(query), 300);
  };

  /** Show the chat, also one that was deleted here before. */
  const activateRoom = (roomId: string, targetAddress: string) => {
    chatStore.clearDeletedRoom(roomId);
    putOnList(roomId, targetAddress);
    chatStore.setActiveRoom(roomId);
    chatStore.refreshRooms();
  };

  /** The private chat with the given address: the one there is, their invitation, or
   *  a new one with an invitation to them. Opens it and returns its ID, null when
   *  that did not work. */
  const getOrCreateRoom = async (targetAddress: string): Promise<string | null> => {
    isCreatingRoom.value = true;
    try {
      const rooms = await waitForDirectRooms(targetAddress);
      const existing = rooms.find(({ roomId }) => !isAbsentChat(roomId));
      // As if it could not be opened: under this PIN nothing may tell that the chat exists.
      if (!existing && rooms.length > 0) return null;
      if (existing?.mine === "invite") await chatStore.acceptInvite(existing.roomId);
      // They left it: what is written there reaches them only if they are invited again.
      if (existing?.theirs === "leave") void inviteAgain(existing.roomId, targetAddress);
      const roomId = existing?.roomId ?? await createDirectRoom(targetAddress);
      if (roomId) activateRoom(roomId, targetAddress);
      return roomId;
    } catch (e) {
      console.error("[useContacts] getOrCreateRoom error:", e);
      return null;
    } finally {
      isCreatingRoom.value = false;
    }
  };

  /**
   * High-level "add by nickname or address" entry point used by the contact
   * search UI and the invite deep-link accept flow. Collapses four behaviors:
   *
   *   1. Blank/self input → `{ status: "not_found" }` (no network).
   *   2. Input already looks like a bastyon address → create DM directly.
   *   3. Search finds exactly one user → create DM with that user.
   *   4. Search finds multiple users → `{ status: "multiple" }`; the caller
   *      renders `searchResults` so the user can pick. No DM is created.
   *   5. Search finds nothing → `{ status: "not_found" }` and
   *      `searchError = "search.userNotFound"`.
   */
  const addByNickname = async (query: string): Promise<AddByNicknameResult> => {
    const trimmed = query.trim();
    const myAddress = authStore.address ?? "";

    if (!trimmed || trimmed === myAddress) {
      return { status: "not_found" };
    }

    // Fast path: the user pasted a full bastyon address — skip search tiers.
    if (BASTYON_ADDRESS_RE.test(trimmed)) {
      const roomId = await getOrCreateRoom(trimmed);
      return roomId ? { status: "created", roomId } : { status: "not_found" };
    }

    await searchUsers(trimmed);
    const candidates = searchResults.value;

    if (candidates.length === 0) return { status: "not_found" };

    if (candidates.length === 1) {
      const roomId = await getOrCreateRoom(candidates[0].address);
      return roomId ? { status: "created", roomId } : { status: "not_found" };
    }

    return { status: "multiple", candidates };
  };

  return {
    isSearching,
    isCreatingRoom,
    searchQuery,
    searchResults,
    searchError,
    searchUsers,
    debouncedSearch,
    getOrCreateRoom,
    addByNickname,
  };
}

export type AddByNicknameResult =
  | { status: "created"; roomId: string }
  | { status: "not_found" }
  | { status: "multiple"; candidates: User[] };
