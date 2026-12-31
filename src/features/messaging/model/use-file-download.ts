import { ref, getCurrentScope, onScopeDispose, type Ref } from "vue";
import { useAuthStore } from "@/entities/auth";
import type { FileInfo, Message } from "@/entities/chat";
import { getMatrixClientService } from "@/entities/matrix";
import type { PcryptoRoomInstance } from "@/entities/matrix/model/matrix-crypto";
import { hexEncode } from "@/shared/lib/matrix/functions";
import { isNative, isElectron, isAndroid } from "@/shared/lib/platform";
import { sanitizeFileName } from "@/shared/lib/file-name-sanitizer";
import { useBugReport } from "@/features/bug-report";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import {
  CryptoNotReadyError,
  isNetworkBlocked,
  MediaUnavailableError,
  MissingUrlError,
  NetworkBlockedError,
} from "@/shared/lib/network/typed-network-errors";
import { waitForRoomCrypto } from "@/entities/matrix/model/wait-for-crypto";
import { DecryptTimeoutError, runFileDecrypt } from "./decrypt-queue";
import { createSemaphore } from "@/shared/lib/semaphore";
import { getMediaCache, type MediaCacheCategory } from "@/shared/lib/media-cache";
import { MATRIX_SERVER, MATRIX_MIRRORS } from "@/shared/config/constants";
import { MessageType, MessageStatus, useChatStore } from "@/entities/chat";
import { getChatDb, isChatDbReady } from "@/shared/lib/local-db";
import {
  downloadMediaViaTorFile,
  shouldUseNativeTorDownload,
} from "@/shared/lib/file-transfer/tor-media-transfer";
import {
  fetchBlobWithProgress,
  type TransferProgress,
} from "@/shared/lib/file-transfer/fetch-blob-with-progress";
import { afterMessages, claimLineForMedia } from "@/shared/lib/network/open-chat-line";

/** Classify a message into the Settings → Storage tab buckets.
 *  - `media` = photos + videos + video circles
 *  - `voice` = audio messages (Forta only ships voice notes via audio)
 *  - `file`  = catch-all for documents, archives, anything else
 *  We rely on MessageType primarily; mime is a secondary signal for the
 *  rare case where senders mis-set the type (e.g. an old client uploading
 *  audio as a generic file). */
function classifyForCache(messageType: MessageType, mime: string | undefined): MediaCacheCategory {
  switch (messageType) {
    case MessageType.image:
    case MessageType.video:
    case MessageType.videoCircle:
      return "media";
    case MessageType.audio:
      return "voice";
    case MessageType.file: {
      const top = (mime ?? "").split("/")[0]?.toLowerCase() ?? "";
      if (top === "image" || top === "video") return "media";
      if (top === "audio") return "voice";
      return "file";
    }
    default:
      return "file";
  }
}

/** Coarse classification of a download/decrypt failure for UI branching.
 *  - `crypto` — AES-SIV / membership / decryption failure; the user should
 *               ask the sender to resend. Not an actionable bug.
 *  - `network` — fetch / timeout / 5xx; usually transient.
 *  - `unknown` — anything else (default before classification). */
export type FileDownloadErrorKind = "crypto" | "network" | "unknown" | null;

/** Stage of an in-flight download, for the bubble's progress UI. */
export type FileDownloadPhase = "download" | "decrypt";

interface FileDownloadState {
  loading: boolean;
  error: string | null;
  errorKind: FileDownloadErrorKind;
  objectUrl: string | null;
  blob: Blob | null;
  /** Set while `loading`; null otherwise. */
  phase: FileDownloadPhase | null;
  /** Network progress 0–100 during the "download" phase; null when the
   *  size is unknown (indeterminate). */
  progress: number | null;
  /** Bytes received so far (0 when unknown). */
  loadedBytes: number;
}

/** Progress callback threaded through downloadAndDecrypt. */
type DownloadProgressHandler = (phase: FileDownloadPhase, progress: TransferProgress | null) => void;

/** Options for `download()`. `forceRefetch` is the retry-after-watchdog
 *  escape hatch: when a stuck encrypted blob never reaches loadedmetadata,
 *  the user clicks retry and the call site sets this flag to drop the
 *  cached objectUrl and rerun fetch + decrypt with a fresh URL. */
export interface DownloadOpts {
  forceRefetch?: boolean;
  /** Background fetch nobody asked for (voice prefetch / auto-advance): on
   *  failure only log and record the state — no toast, no bug-report modal
   *  popping up on whatever screen is open. */
  silent?: boolean;
  /** The bubble loads it by itself: after the messages of the open chat, and
   *  stopped when another chat needs the line (open-chat-line.ts). */
  automatic?: boolean;
}

/** Errors that mean "this ciphertext cannot be decrypted with the keys we
 *  have" — the sender's room state and ours diverged, or they encrypted to
 *  the wrong recipient set. Surfacing these as bug-reports drowns the actual
 *  signal: the user should retry or ask the sender to resend, not file a bug.
 *
 *  Source patterns (informational, not exhaustive):
 *   - `AES-SIV: ciphertext verification failure!` — miscreant.SIV.open()
 *   - `ciphertext verification` — generic miscreant phrasing
 *   - `emptyforme` — body has no entry for this user (stale recipient set)
 *   - `emptykey` — derived AES key missing for userid (same class as emptyforme)
 *   - `no encrypted payload for this user` — same condition, friendlier text */
const CRYPTO_ERROR_PATTERNS: RegExp[] = [
  /AES-SIV/i,
  /ciphertext verification/i,
  /\bemptyforme\b/i,
  /\bemptykey\b/i,
  /no encrypted payload for this user/i,
];

function isCryptoError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return CRYPTO_ERROR_PATTERNS.some((re) => re.test(msg));
}

/** Coarse 5xx / fetch-failure / timeout classifier. We deliberately *don't*
 *  match the bare word "network" — too many unrelated error messages mention
 *  it in passing. Instead we rely on:
 *   - `DOMException(AbortError)` — fetch timeout / user-cancel.
 *   - `TypeError: Failed to fetch` (Chrome) / `NetworkError when attempting to
 *     fetch resource` (Firefox) / `Load failed` (Safari) — connectivity loss.
 *   - 5xx HTTP responses — server-side transient failure. */
function isNetworkError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (
    err instanceof NetworkBlockedError ||
    err instanceof MediaUnavailableError ||
    err instanceof CryptoNotReadyError
  ) {
    return true;
  }
  if (err instanceof TypeError) {
    return /failed to fetch|networkerror|load failed/i.test(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /Download failed:\s*5\d{2}|timeout/i.test(msg);
}

function classifyError(err: unknown): FileDownloadErrorKind {
  if (isCryptoError(err)) return "crypto";
  if (isNetworkError(err)) return "network";
  return "unknown";
}

/** Stable hash of an error for dedup keys — short, message-only. */
function errorHash(err: unknown): string {
  if (err instanceof Error) return `${err.name}:${err.message.slice(0, 80)}`;
  return String(err).slice(0, 80);
}

/** Per-message dedup window for automatic bug-reports. One real failure
 *  used to fan out into 12 identical reports (issues #290–300, #312)
 *  through retry + visibilitychange + re-mount paths. */
const BUG_REPORT_DEDUP_WINDOW_MS = 5 * 60_000;
/** Soft cap before prune kicks in. The map only holds (messageKey, errorHash)
 *  → timestamp; 500 entries is ~70 KB. Long-running Electron sessions could
 *  otherwise grow this unbounded across hours. */
const BUG_REPORT_DEDUP_PRUNE_THRESHOLD = 500;
const bugReportDedupMap = new Map<string, number>();

/** Drop entries whose timestamp is older than the dedup window. Cheap O(N)
 *  pass triggered only when the map exceeds the soft cap, so the common path
 *  stays O(1). */
function pruneDedupMap(): void {
  if (bugReportDedupMap.size < BUG_REPORT_DEDUP_PRUNE_THRESHOLD) return;
  const cutoff = Date.now() - BUG_REPORT_DEDUP_WINDOW_MS;
  for (const [key, ts] of bugReportDedupMap) {
    if (ts < cutoff) bugReportDedupMap.delete(key);
  }
}

/** Decide whether a download error should auto-open the bug-report modal.
 *  Returns false for crypto failures (always user-actionable, never a bug),
 *  for our own typed transient/region errors (those already show a clear
 *  user message — auto-bug-report on top is just noise), and for repeats of
 *  the same (messageId, error) within the dedup window. */
function shouldAutoReport(messageKey: string, err: unknown): boolean {
  if (isCryptoError(err)) return false;
  // A slow device, not a bug; the bubble already offers a retry.
  if (err instanceof DecryptTimeoutError) return false;
  if (
    err instanceof CryptoNotReadyError ||
    err instanceof NetworkBlockedError ||
    err instanceof MediaUnavailableError ||
    err instanceof MissingUrlError
  ) {
    return false;
  }
  pruneDedupMap();
  const key = `${messageKey}:${errorHash(err)}`;
  const last = bugReportDedupMap.get(key) ?? 0;
  const now = Date.now();
  if (now - last < BUG_REPORT_DEDUP_WINDOW_MS) return false;
  bugReportDedupMap.set(key, now);
  return true;
}

/** TEST-ONLY: clear the dedup map between test cases. */
export function _resetBugReportDedupForTests(): void {
  bugReportDedupMap.clear();
}

/** Toast duration for typed transient errors. 5s gives the user enough time
 *  to read the message but doesn't dwell so long that it overlaps with the
 *  next action they take. */
const TYPED_ERROR_TOAST_MS = 5_000;

/** Toast dedup window — keyed by (cacheKey, errorKey). Surface the same
 *  user-facing toast at most once per window per message. Without dedup,
 *  Vue re-renders (e.g. virtual scroller recycling, parent re-key cascades
 *  from unrelated reactive updates like a chat-list refresh) call download()
 *  again for already-failed media, and each failure re-fires the toast —
 *  visible as repeated "Server unreachable" notifications during routine
 *  navigation. */
const TOAST_DEDUP_WINDOW_MS = 60_000;
const TOAST_DEDUP_PRUNE_THRESHOLD = 500;
const toastDedupMap = new Map<string, number>();

function pruneToastDedup(): void {
  if (toastDedupMap.size < TOAST_DEDUP_PRUNE_THRESHOLD) return;
  const cutoff = Date.now() - TOAST_DEDUP_WINDOW_MS;
  for (const [k, ts] of toastDedupMap) {
    if (ts < cutoff) toastDedupMap.delete(k);
  }
}

/** TEST-ONLY: clear the toast dedup map between test cases. */
export function _resetToastDedupForTests(): void {
  toastDedupMap.clear();
}

/** Show a localised toast when a download failure resolves to one of our
 *  typed transient errors. Silent for everything else — generic errors are
 *  still surfaced via the in-bubble retry UI and the auto-bug-report flow.
 *  Deduped per (cacheKey, errorKey) within TOAST_DEDUP_WINDOW_MS so that
 *  repeated re-attempts during the same network glitch do not spam the user. */
function surfaceTypedErrorToast(err: unknown, cacheKey: string): void {
  let key:
    | "errors.networkBlocked"
    | "errors.cryptoNotReady"
    | "errors.mediaUnavailable"
    | "errors.missingUrl"
    | null = null;
  if (err instanceof NetworkBlockedError) key = "errors.networkBlocked";
  else if (err instanceof CryptoNotReadyError) key = "errors.cryptoNotReady";
  else if (err instanceof MediaUnavailableError) key = "errors.mediaUnavailable";
  else if (err instanceof MissingUrlError) key = "errors.missingUrl";
  if (!key) return;

  pruneToastDedup();
  const dedupKey = `${cacheKey}:${key}`;
  const now = Date.now();
  const last = toastDedupMap.get(dedupKey) ?? 0;
  if (now - last < TOAST_DEDUP_WINDOW_MS) return;
  toastDedupMap.set(dedupKey, now);

  try {
    useToast().toast(tRaw(key), "error", TYPED_ERROR_TOAST_MS);
  } catch (toastErr) {
    // useToast() requires a Vue effect scope; in unusual runtime paths
    // (worker contexts, headless tests without scope) it may throw.
    // Don't let a failed toast mask the original download error.
    console.warn("[use-file-download] toast surface failed:", toastErr);
  }
}

/** Refetch a Matrix event by id and extract a fresh FileInfo with the
 *  server URL + secrets. Used to recover from rows where an optimistic
 *  `blob:` URL survived a reload because confirmMediaSent never ran —
 *  e.g. the /sync echo won the race against the queue's catch path
 *  (WEE-40). Returns the healed FileInfo, or null when the event is
 *  unavailable or doesn't carry a usable url.
 *
 *  Side effect: persists the healed FileInfo to Dexie so future renders
 *  of the same message skip this fetch entirely. Persistence failures
 *  are non-fatal — the caller will still get the healed FileInfo for
 *  the current download attempt. */
export async function tryHealStaleBlobFileInfo(
  eventId: string,
  roomId: string,
  fileInfo: FileInfo,
): Promise<FileInfo | null> {
  try {
    const matrix = getMatrixClientService();
    const event = await matrix.fetchRoomEvent(roomId, eventId);
    if (!event) return null;
    const content = event.content as Record<string, unknown> | undefined;
    if (!content) return null;
    const rawUrl = typeof content.url === "string" ? content.url : undefined;
    if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
      // Event itself carries no real server URL — sender lost it too.
      return null;
    }

    // Secrets may live under three shapes depending on the sending client:
    //  - `content.info.secrets`   — modern m.image / m.video / m.audio with explicit info
    //  - `content.secrets`        — older m.file shape that emits top-level secrets
    //  - `content.pbody.secrets`  — legacy Bastyon shape; downloadAndDecrypt
    //                                already reads from this path (use-file-download.ts:471)
    // Cover all three so a heal on a legacy-format encrypted attachment
    // doesn't silently lose its keys and surface a crypto failure on next
    // decrypt attempt.
    let secrets: FileInfo["secrets"] | undefined;
    const info = content.info as Record<string, unknown> | undefined;
    const pbody = content.pbody as Record<string, unknown> | undefined;
    if (info && info.secrets && typeof info.secrets === "object") {
      secrets = info.secrets as FileInfo["secrets"];
    } else if (content.secrets && typeof content.secrets === "object") {
      secrets = content.secrets as FileInfo["secrets"];
    } else if (pbody && pbody.secrets && typeof pbody.secrets === "object") {
      secrets = pbody.secrets as FileInfo["secrets"];
    }

    const healed: FileInfo = {
      ...fileInfo,
      url: rawUrl,
      ...(secrets ? { secrets } : {}),
    };

    if (isChatDbReady()) {
      try {
        await getChatDb().messages.updateFileInfo(eventId, healed);
      } catch (persistErr) {
        // Heal still works for this attempt — only future renders pay
        // the refetch cost again. Don't bubble.
        console.warn("[use-file-download] heal: persist failed:", persistErr);
      }
    }

    return healed;
  } catch (e) {
    console.warn("[use-file-download] heal: fetchRoomEvent failed:", e);
    return null;
  }
}

/** Max concurrent media network downloads (fetch + decrypt). Opening a DM
 *  with N photos used to fire N full-size `fetch` at once: they competed for
 *  the channel while the serialized decrypt made the last image wait on every
 *  prior one, and the burst froze the UI on low-end Android. A small pool lets
 *  the visible media load a few at a time instead of all-at-once (WEE-71, H2).
 *  Shared module-wide so the cap holds across every `useFileDownload()`
 *  instance (feed bubbles, MediaGrid, MediaViewer). */
const MEDIA_FETCH_CONCURRENCY = 3;
const mediaDownloadGate = createSemaphore(MEDIA_FETCH_CONCURRENCY);

/** TEST-ONLY: expose in-flight count for the concurrency-pool regression. */
export function _mediaGateActiveForTests(): number {
  return mediaDownloadGate.active;
}

/** Files that bubbles load by themselves. A chat that is left and opened again
 *  joins the download that still runs, instead of starting it once more. */
const automaticLoads = new Map<string, { file: Promise<Blob>; reports: Set<DownloadProgressHandler> }>();

function loadAutomatically(
  key: string,
  roomId: string,
  load: (report: DownloadProgressHandler, stop: AbortSignal) => Promise<Blob>,
  report: DownloadProgressHandler,
): Promise<Blob> {
  const running = automaticLoads.get(key);
  if (running) {
    running.reports.add(report);
    return running.file;
  }
  // Another chat was opened while this bubble looked into the media cache.
  if (openRoomId !== null && openRoomId !== roomId) {
    return Promise.reject(new DOMException("Another chat is open", "AbortError"));
  }
  const reports = new Set([report]);
  const stop = claimLineForMedia(roomId);
  const file = afterMessages()
    .then(() => load((phase, progress) => { for (const tell of reports) tell(phase, progress); }, stop))
    .finally(() => { if (automaticLoads.get(key)?.file === file) automaticLoads.delete(key); });
  automaticLoads.set(key, { file, reports });
  return file;
}

/** Cache of already-decrypted file object URLs: eventId → objectUrl */
const cache = new Map<string, string>();

/** Room each cached entry belongs to, so a chat switch can free the media of
 *  the chat being left without touching the one being opened. */
const cacheRoomIds = new Map<string, string>();

/** Every live instance's reactive `states` map. A revoke below kills a URL for
 *  the whole app, but each consumer keeps its own copy of that string — and
 *  every read site guards with `getState(key).objectUrl ?? download()`, so a
 *  dead-but-truthy URL suppresses the re-download and the media silently fails
 *  (blank MediaViewer, black video, voice that never plays, save that writes
 *  nothing). Clearing the instance copies alongside the cache keeps the whole
 *  app's view of a revoked URL consistent. */
const liveStateMaps = new Set<Ref<Record<string, FileDownloadState>>>();

/** Drop the cached object URL from every live consumer for the given keys. */
function clearInstanceUrls(keys: Iterable<string>) {
  const targets = keys instanceof Set ? keys : new Set(keys);
  if (targets.size === 0) return;
  for (const states of liveStateMaps) {
    for (const key of targets) {
      const state = states.value[key];
      if (!state) continue;
      state.objectUrl = null;
      state.blob = null;
    }
  }
}

/** Keys whose URL must outlive chat switches and consumer unmounts: the voice
 *  message that is playing and the one prefetched after it. Ref-counted, since
 *  the player and the prefetch may pin the same key. */
const pinnedKeys = new Map<string, number>();

/** Room the user has open, as last reported by `revokeFileUrlsOutsideRoom`.
 *  `unpinFileUrl` frees a URL right away when its chat is no longer open. */
let openRoomId: string | null = null;

function revokeCachedKey(key: string) {
  const url = cache.get(key);
  if (url) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  cache.delete(key);
  cacheRoomIds.delete(key);
}

/** Keep `key`'s blob URL alive across chat switches and consumer unmounts
 *  until the matching `unpinFileUrl`. */
export function pinFileUrl(key: string) {
  pinnedKeys.set(key, (pinnedKeys.get(key) ?? 0) + 1);
}

/** Release a pin. When the last pin goes and nothing would keep the URL
 *  otherwise (its chat is closed, or no consumer is mounted), revoke it now —
 *  no later chat switch would sweep it. */
export function unpinFileUrl(key: string) {
  const count = pinnedKeys.get(key);
  if (count === undefined) return;
  if (count > 1) {
    pinnedKeys.set(key, count - 1);
    return;
  }
  pinnedKeys.delete(key);
  if (!cache.has(key)) return;
  if (liveConsumers > 0 && cacheRoomIds.get(key) === openRoomId) return;
  revokeCachedKey(key);
  clearInstanceUrls([key]);
}

/** TEST-ONLY: number of pinned keys. */
export function _pinnedKeyCountForTests(): number {
  return pinnedKeys.size;
}

/** Revoke all cached blob URLs and clear the cache, pinned ones included
 *  (logout). */
export function revokeAllFileUrls() {
  const revoked = new Set(cache.keys());
  for (const url of cache.values()) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  cache.clear();
  cacheRoomIds.clear();
  pinnedKeys.clear();
  clearInstanceUrls(revoked);
}

/** Revoke every cached blob URL except pinned ones. */
function revokeUnpinnedFileUrls() {
  const revoked = new Set<string>();
  for (const key of [...cache.keys()]) {
    if (pinnedKeys.has(key)) continue;
    revokeCachedKey(key);
    revoked.add(key);
  }
  clearInstanceUrls(revoked);
}

/** Revoke every cached blob URL that does not belong to `roomId` (pass null to
 *  revoke everything); pinned keys survive. Called on chat switch: the decrypted bytes of the chat
 *  we just left would otherwise pin RAM for the rest of the session, since the
 *  cache is only freed when the last `useFileDownload()` consumer unmounts.
 *  The persistent media cache still holds the bytes, so reopening that chat
 *  re-mints the URLs without a network round-trip. */
export function revokeFileUrlsOutsideRoom(roomId: string | null) {
  openRoomId = roomId;
  const revoked = new Set<string>();
  for (const key of [...cache.keys()]) {
    if (roomId !== null && cacheRoomIds.get(key) === roomId) continue;
    if (pinnedKeys.has(key)) continue;
    revokeCachedKey(key);
    revoked.add(key);
  }
  clearInstanceUrls(revoked);
}

/** Remove a specific entry from the download cache (e.g. before blob URL revocation) */
export function invalidateDownloadCache(key: string) {
  cache.delete(key);
  cacheRoomIds.delete(key);
}

const MAX_RETRIES = 3;
const RETRY_DELAYS = [1000, 3000, 6000]; // 1s, 3s, 6s

/** Deadline for the response headers of one fetch attempt. MIUI / Tor
 *  routinely keep TCP connections open with no data forever — unmitigated
 *  this hangs the UI indefinitely. 30s is long enough for slow 3G but short
 *  enough to surface a clear error to the user. */
const FETCH_TIMEOUT_MS = 30_000;

/** Deadline between two body chunks. The headers deadline alone left a
 *  connection that went silent mid-body spinning forever. */
const FETCH_IDLE_TIMEOUT_MS = 30_000;

/** Non-retriable HTTP status codes — fast-fail instead of burning the
 *  retry budget on a guaranteed-failure response. */
const NON_RETRIABLE_STATUSES = new Set([400, 401, 403, 404, 410, 415]);

/** Monotonic counter so two cache-bust values produced inside the same
 *  millisecond (Date.now() granularity) still differ. Without this, fast
 *  back-to-back retries can collide on the same `cb=` value, defeating the
 *  Service-Worker / CDN bust. */
let cacheBustCounter = 0;

/** Append a cache-bust query parameter on retry attempts. The first attempt
 *  (`attempt === 0`) is left pristine: server-side caches only matter once
 *  we've already seen a confirmed miss, and polluting the canonical URL
 *  hurts CDN hit rates. Retries (`attempt >= 1`) get a unique `cb=` so
 *  Service Workers, browser HTTP cache, and intermediate proxies all
 *  re-resolve instead of replaying the prior failure.
 *
 *  `blob:` and `data:` URIs are left untouched: query strings are not part of
 *  their grammar, so appending `?cb=...` would mangle the URL and break the
 *  fetch. Those schemes also bypass HTTP caches by construction — there is
 *  nothing to bust. */
export function appendCacheBust(url: string, attempt: number): string {
  if (attempt <= 0) return url;
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}cb=${Date.now()}_${++cacheBustCounter}`;
}

/** Resolve a Matrix `mxc://` URI to an HTTP download URL via the active
 *  Matrix client. Non-mxc inputs (`https://`, `blob:`, `data:`) pass through
 *  unchanged — those are already directly fetchable.
 *
 *  Returns `null` only when the input is `mxc://` and the Matrix client
 *  cannot resolve it (no client / no baseUrl). Callers treat null as a
 *  terminal media-unavailable failure: nothing the retry loop can do.
 *
 *  Called fresh on every retry attempt so transient client state changes
 *  (homeserver baseUrl rotation, access-token refresh) take effect between
 *  attempts. Historically the download path passed `fileInfo.url` straight
 *  to `fetch`, and for encrypted attachments from non-Bastyon clients
 *  (Element / Cinny / forwarded messages) that URL is `mxc://...`, which
 *  Capacitor's WebView shim rejects with `TypeError: Failed to fetch`. That
 *  one missing translation accounts for the largest media-failure cluster
 *  on the bug board (forta-bugs #776 #763 #648 #513 #475 #441 #373). */
export function resolveMediaUrl(url: string): string | null {
  if (!url.startsWith("mxc://")) return url;
  try {
    return getMatrixClientService().mxcToHttp(url);
  } catch {
    // Matrix service not yet initialised (cold start race) — treat as a
    // resolve miss; the outer error path surfaces MediaUnavailableError.
    return null;
  }
}

/** All media hosts in attempt-priority order: primary first, then mirrors.
 *  Mirrors bastyon-chat's `[].concat([baseUrl], mirrors)` in `pingServers`. */
const MEDIA_HOSTS = [MATRIX_SERVER, ...MATRIX_MIRRORS];

/** Pick the current homeserver first, then alternate to its configured peer.
 *  This matters when the Matrix client already failed over to a mirror: an
 *  mxc URL may still resolve to the primary hostname, which could be blocked. */
export function mediaHostForAttempt(attempt: number, activeHost = MATRIX_SERVER): string {
  const activeIndex = MEDIA_HOSTS.indexOf(activeHost);
  const startIndex = activeIndex < 0 ? 0 : activeIndex;
  const offset = ((attempt % MEDIA_HOSTS.length) + MEDIA_HOSTS.length) % MEDIA_HOSTS.length;
  return MEDIA_HOSTS[(startIndex + offset) % MEDIA_HOSTS.length];
}

/** Read the host currently serving the Matrix client; fall back to the default
 *  primary before initialization or if a custom client URL is in use. */
function activeMediaHost(): string {
  try {
    const host = new URL(getMatrixClientService().getHomeserverUrl()).hostname;
    return MEDIA_HOSTS.includes(host) ? host : MATRIX_SERVER;
  } catch {
    return MATRIX_SERVER;
  }
}

/** Alternate between configured media hosts without redirecting foreign URLs. */
export function rewriteMediaHost(url: string, host: string): string {
  if (!MEDIA_HOSTS.includes(host)) return url;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return url;
    if (u.hostname === host || !MEDIA_HOSTS.includes(u.hostname)) return url;
    u.hostname = host;
    return u.toString();
  } catch {
    return url;
  }
}

/** True for failures that look like a network/server issue we should label
 *  as such (5xx, timeouts, AbortError, fetch-network errors). Used to scope
 *  `wrapTransientError`: only network-shaped errors get re-cast into
 *  `MediaUnavailableError`. Generic application errors (e.g. QuotaExceeded,
 *  unexpected exceptions inside the decrypt path) pass through unchanged so
 *  the auto-bug-report flow still fires for them. */
function looksLikeNetworkTransient(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof TypeError) {
    // \bload failed\b prevents accidental matches against our own
    // "Download failed: 5xx" path-style errors.
    return /failed to fetch|networkerror|\bload failed\b/i.test(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /Download failed:\s*5\d{2}|timeout/i.test(msg);
}

/** Wrap a final transient failure (after retries are exhausted) into a typed
 *  error so callers can branch on instanceof checks instead of regexing
 *  message strings.
 *
 *   - `NetworkBlockedError` — "request never reached the server" (region /
 *     firewall / offline).
 *   - `CryptoNotReadyError` — keys still loading; bubbles through unchanged
 *     so the UI can show "wait" UX.
 *   - `MediaUnavailableError` — 5xx / timeout / AbortError persisting after
 *     retries.
 *
 *  Anything else is *not* wrapped: a generic `Error("QuotaExceeded")` from
 *  the decrypt path is more useful as itself than re-cast as media-
 *  unavailable, both for `console.error` traces and for bug-report dedup. */
export function wrapTransientError(err: unknown, mxcUrl: string): Error {
  if (
    err instanceof NetworkBlockedError ||
    err instanceof MediaUnavailableError ||
    err instanceof CryptoNotReadyError
  ) {
    return err;
  }
  if (isNetworkBlocked(err)) return new NetworkBlockedError(err);
  if (looksLikeNetworkTransient(err)) return new MediaUnavailableError(mxcUrl, err);
  return err instanceof Error ? err : new Error(String(err));
}

/** Download and optionally decrypt a file from the Matrix server.
 *  Retries up to MAX_RETRIES times on transient failures (network, crypto not ready).
 *
 *  @param signal — optional external AbortSignal. When this signal aborts
 *                  the in-flight fetch is torn down immediately and no
 *                  further retry attempts are made. */
async function downloadAndDecrypt(
  fileInfo: FileInfo,
  roomId: string,
  senderId: string,
  timestamp: number,
  signal?: AbortSignal,
  onProgress?: DownloadProgressHandler,
): Promise<Blob> {
  if (!fileInfo.url) throw new MissingUrlError();
  // Local-only schemes (blob:, data:) never reach the homeserver — they
  // are an optimistic placeholder set by createLocal that should have
  // been overwritten by confirmMediaSent once the upload completes. If
  // we still see one here, the upload was aborted, crashed mid-flight,
  // or the row predates the WEE-28 send-shape fix. fetch(blob:) on a
  // document that no longer owns that blob throws a Security Error,
  // which `wrapTransientError` then miscategorises as a network failure
  // and the retry loop pointlessly burns 10s of spinner UI. Fast-fail
  // with MissingUrlError so the UI surfaces "no usable file URL" and
  // the user gets a meaningful state instead of an endless retry.
  if (fileInfo.url.startsWith("blob:") || fileInfo.url.startsWith("data:")) {
    throw new MissingUrlError();
  }
  if (signal?.aborted) throw new DOMException("Download cancelled", "AbortError");

  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) throw new DOMException("Download cancelled", "AbortError");
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt - 1] ?? 6000));
    }

    try {
      // Download the file (with hard timeout to avoid indefinite MIUI/Tor stalls).
      // Resolve mxc:// → http on every attempt so a fresh homeserver baseUrl /
      // access-token rotation takes effect between retries. Without this,
      // encrypted attachments from non-Bastyon clients (forta-bugs #776 #763
      // #648 #513 #475 #441 #373) carry raw mxc:// URIs that fetch() rejects
      // with TypeError: Failed to fetch on every attempt.
      // On retry attempts, append a cache-bust so Service Workers / CDN edges
      // don't replay the prior failure response (issues #648, #641, #637).
      let blob: Blob;
      const resolvedUrl = resolveMediaUrl(fileInfo.url);
      if (resolvedUrl === null) {
        // Cannot translate mxc:// — Matrix client missing or unknown baseUrl.
        // This is terminal: the retry budget will hit the same null every time.
        throw new MediaUnavailableError(fileInfo.url);
      }
      // Start on the active Matrix homeserver, even if mxcToHttp returned the
      // primary hostname. Then alternate hosts on retries for recovery.
      const hostUrl = rewriteMediaHost(resolvedUrl, mediaHostForAttempt(attempt, activeMediaHost()));
      const fetchUrl = appendCacheBust(hostUrl, attempt);
      const reportDownload = (p: TransferProgress) => onProgress?.("download", p);
      onProgress?.("download", null);
      if (shouldUseNativeTorDownload()) {
        blob = await downloadMediaViaTorFile(fetchUrl, { signal, onProgress: reportDownload });
      } else {
        // Non-2xx throws HttpStatusError carrying `.status`, which the catch
        // block below uses to fast-fail non-retriable codes.
        blob = await fetchBlobWithProgress(fetchUrl, {
          signal,
          onProgress: reportDownload,
          expectedSize: fileInfo.size,
          headersTimeoutMs: FETCH_TIMEOUT_MS,
          idleTimeoutMs: FETCH_IDLE_TIMEOUT_MS,
        });
      }

      // If the file has secrets, we need to decrypt it.
      // Race against Matrix sync: if the user opens an E2E chat right after
      // login, `pcrypto.rooms[roomId]` may not yet be populated. Park briefly
      // for it to materialise instead of immediately failing the attempt
      // (issue #616). On timeout, CryptoNotReadyError bubbles up and the
      // outer retry loop gets one more shot.
      if (fileInfo.secrets?.keys) {
        const authStore = useAuthStore();
        const roomCrypto = await waitForRoomCrypto(
          roomId,
          () => authStore.pcrypto?.rooms[roomId] as PcryptoRoomInstance | undefined,
          undefined,
          // Register the room ourselves rather than waiting for someone else
          // to do it. Observing `pcrypto.rooms` alone deadlocked whenever the
          // SDK had not materialized the room: no other caller was on the way,
          // so the poll ran its full budget and threw every single time.
          () => useChatStore().ensureRoomCrypto(roomId),
        );

        // Build event-like object for decryptKey.
        // decryptKey reads secrets from either content.keys, content.info.secrets,
        // or content.pbody.secrets (backward-compat with old bastyon-chat format),
        // so we surface the secret under both `info` and `pbody` paths to cover
        // messages written by either schema generation.
        const hexSender = hexEncode(senderId).toLowerCase();
        const event: Record<string, unknown> = {
          content: {
            info: { secrets: fileInfo.secrets },
            pbody: { secrets: fileInfo.secrets },
          },
          sender: hexSender,
          origin_server_ts: timestamp,
        };

        const decryptKey = await roomCrypto.decryptKey(event);
        onProgress?.("decrypt", null);
        // Decrypt via the crypto Web Worker when available — parallel and
        // off the main thread (WEE-92); falls back to the legacy serial
        // main-thread queue otherwise (#306/#370 freeze guard).
        // Pass the declared plaintext MIME so new ciphertexts (stored as
        // application/octet-stream) restore with the right type instead
        // of falling through to a generic binary fallback.
        const decryptedFile = await runFileDecrypt(
          () => roomCrypto.decryptFile(blob, decryptKey, fileInfo.type),
          { sizeBytes: blob.size },
        );
        blob = decryptedFile;
      }

      return blob;
    } catch (e) {
      lastError = e;
      // User cancel is terminal — no retries.
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      // Crypto failures (AES-SIV MAC, emptyforme, etc.) are deterministic for a
      // given ciphertext + key set. Retrying burns 1+3+6=10s of spinner UI on
      // top of an already failed decrypt — and the retry will produce the same
      // error. Fast-fail so the friendly "ask sender to resend" UX appears
      // immediately.
      if (isCryptoError(e)) throw e;
      // The device is too slow for this file. Another attempt would decrypt
      // the same bytes just as slowly while the timed-out one still runs.
      if (e instanceof DecryptTimeoutError) throw e;
      // Crypto-not-ready already paid 5 s of polling inside waitForRoomCrypto.
      // Re-entering the outer retry loop would burn another 1+3+6 s × 5 s of
      // polling = up to ~40 s before the user sees an error. Fast-fail and
      // let the user pull-to-refresh once Matrix sync has actually settled —
      // the toast tells them what's going on.
      if (e instanceof CryptoNotReadyError) throw e;
      // Don't retry on permanent errors (missing URL, 4xx client errors)
      if (e instanceof MissingUrlError) throw e;
      // mxc:// could not be resolved to an http URL (no Matrix client, no
      // baseUrl). Every retry will hit the same null — fast-fail.
      if (e instanceof MediaUnavailableError) throw e;
      if (e instanceof Error) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const status = (e as any).status as number | undefined;
        if (status !== undefined && NON_RETRIABLE_STATUSES.has(status)) throw e;
        // Legacy substring match in case status wasn't attached
        if (e.message.includes("404") || e.message.includes("403") || e.message.includes("415")) {
          throw e;
        }
      }
      // Retry on transient errors (network, crypto not ready, timeout, etc.)
    }
  }

  // Retries exhausted — surface a typed error so the UI can show the right
  // message (region-block UX vs. generic media-unavailable UX) instead of
  // a bare TypeError stringified into the toast.
  throw wrapTransientError(lastError, fileInfo.url);
}

/** Resolve a decrypted Blob for a media message without touching the per-event
 *  cache or rendering pipeline. Used by the forward path: when the user picks
 *  «Forward» on an image/video/file message, we need the decrypted bytes so
 *  we can wrap them in a `File` and re-upload through `sendImage`/`sendFile`
 *  (preserving forward attribution). The download composable's public
 *  `download()` is unsuitable because it returns an `objectUrl` and mutates
 *  per-message UI state — forward is a one-shot byte access with no UI
 *  side effects.
 *
 *  Returns null when there is no source bytes available (no fileInfo at all,
 *  or a local blob URL whose object has already been revoked). Throws on
 *  network/crypto failures so the caller can surface a clear toast. */
export async function getDecryptedBlobForMessage(
  message: Pick<Message, "fileInfo" | "roomId" | "senderId" | "timestamp">,
  signal?: AbortSignal,
): Promise<Blob | null> {
  const fileInfo = message.fileInfo;
  if (!fileInfo) return null;

  // Local blob URL fast path: the original message was sent from this device
  // and its optimistic blob is still alive. Fetching `blob:` is synchronous-ish
  // and skips the whole download/decrypt loop.
  if (fileInfo.url?.startsWith("blob:")) {
    try {
      const res = await fetch(fileInfo.url, signal ? { signal } : undefined);
      if (res.ok) return await res.blob();
    } catch (e) {
      // Caller cancellation is terminal — don't fall through to a server fetch.
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      // Blob URL was revoked between snapshot and forward — fall through to
      // server-side download below if there's anything to download.
    }
  }

  // Opened on this device before: the decrypted bytes are in the media cache.
  const cached = fileInfo.url ? await getMediaCache()?.get(fileInfo.url).catch(() => null) : null;
  if (cached) return cached;

  // Server-side mxc URL — reuse the full retry + decrypt pipeline.
  return await downloadAndDecrypt(
    fileInfo,
    message.roomId,
    message.senderId,
    message.timestamp,
    signal,
  );
}

/** Convert Blob to base64 data string (without the data:...;base64, prefix) */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      resolve(result.split(",")[1]);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  rar: "application/x-rar-compressed",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  csv: "text/csv",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

function guessMime(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Save media to the Android gallery / Downloads folder via the native
 *  SaveMediaPlugin (MediaStore.insert). Session 58 replaces the prior
 *  FileOpener + Share fallback path that silently degraded to a Share
 *  dialog on Android 14+ scoped storage. */
async function saveFileAndroid(objectUrl: string, fileName: string, mimeType: string) {
  const { registerPlugin } = await import("@capacitor/core");
  const SaveMedia = registerPlugin<{
    save(opts: { base64: string; fileName: string; mimeType: string }): Promise<{ uri: string; path: string }>;
  }>("SaveMedia");

  const response = await fetch(objectUrl);
  const blob = await response.blob();
  const base64 = await blobToBase64(blob);

  // Defence against path traversal / control chars in sender-supplied
  // file names — `fileName` ultimately comes from a Matrix event.
  await SaveMedia.save({ base64, fileName: sanitizeFileName(fileName), mimeType });
}

/** iOS save path — write to Documents and hand off to the system viewer
 *  / Share Sheet. iOS UX expects a Share Sheet, so the legacy pipeline
 *  remains intentional here. Android takes a different path via
 *  `saveFileAndroid`. */
async function saveFileIOS(objectUrl: string, fileName: string, mimeType?: string) {
  const { Filesystem, Directory } = await import("@capacitor/filesystem");
  const { FileOpener } = await import("@capacitor-community/file-opener");

  const response = await fetch(objectUrl);
  const blob = await response.blob();
  const base64 = await blobToBase64(blob);

  // Defence against path traversal / control chars in sender-supplied
  // file names — `fileName` ultimately comes from a Matrix event.
  const safeName = sanitizeFileName(fileName);

  const result = await Filesystem.writeFile({
    path: safeName,
    data: base64,
    directory: Directory.Cache,
  });

  const contentType = mimeType || guessMime(safeName);

  try {
    await FileOpener.open({
      filePath: result.uri,
      contentType,
      openWithDefault: true,
    });
  } catch (openError) {
    console.warn("[saveFile] native open failed, trying share:", openError);
    const { Share } = await import("@capacitor/share");
    await Share.share({
      title: safeName,
      url: result.uri,
      dialogTitle: safeName,
    });
  }
}

/** Route to the platform-specific native save path. */
async function saveFileNative(objectUrl: string, fileName: string, mimeType?: string) {
  const resolvedMime = mimeType || guessMime(fileName);
  if (isAndroid) {
    await saveFileAndroid(objectUrl, fileName, resolvedMime);
  } else {
    await saveFileIOS(objectUrl, fileName, resolvedMime);
  }
}

/** Mirror a progress report into the reactive state. Writes only when the
 *  whole percent changes: a 100 MB body arrives in thousands of chunks and a
 *  reactive write per chunk would re-render the bubble each time. */
function applyProgress(
  state: FileDownloadState,
  phase: FileDownloadPhase,
  progress: TransferProgress | null,
) {
  if (state.phase !== phase) state.phase = phase;
  if (phase !== "download" || !progress) {
    state.progress = null;
    state.loadedBytes = 0;
    return;
  }
  const percent = progress.total > 0
    ? Math.min(100, Math.floor((progress.loaded / progress.total) * 100))
    : null;
  if (percent === state.progress) return;
  state.progress = percent;
  state.loadedBytes = progress.loaded;
}

/** Composable for downloading and decrypting files/images */
/** Live `useFileDownload()` consumers. The unmount cleanup below used to call
 *  `revokeAllFileUrls()` unconditionally, but the cache it clears is
 *  module-wide: one bubble, gallery tile or info panel going away revoked the
 *  blob URLs every *other* live consumer was still displaying. Those consumers
 *  keep their own `states` map, where the dead URL still reads as truthy, so
 *  nothing re-downloaded and the media silently went blank (WEE bug: image
 *  blank on second open). Only the last consumer to leave clears the cache. */
let liveConsumers = 0;

export function useFileDownload() {
  const states = ref<Record<string, FileDownloadState>>({});
  // Only URLs minted here belong to this scope. SyncEngine owns the original
  // optimistic URLs and the shared download cache owns remote copies.
  const localPreviews = new Map<string, string>();
  let disposed = false;

  // Auto-cleanup blob URLs once the last consumer's effect scope is destroyed.
  // Skipped outside an effect scope: without a dispose hook the counter could
  // never come back down and the cache would never be freed.
  if (getCurrentScope()) {
    liveConsumers++;
    liveStateMaps.add(states);
    onScopeDispose(() => {
      disposed = true;
      for (const url of localPreviews.values()) URL.revokeObjectURL(url);
      localPreviews.clear();
      liveStateMaps.delete(states);
      liveConsumers = Math.max(0, liveConsumers - 1);
      if (liveConsumers === 0) revokeUnpinnedFileUrls();
    });
  }

  const getState = (eventId: string): FileDownloadState => {
    if (!states.value[eventId]) {
      states.value[eventId] = {
        loading: false,
        error: null,
        errorKind: null,
        objectUrl: cache.get(eventId) ?? null,
        blob: null,
        phase: null,
        progress: null,
        loadedBytes: 0,
      };
    }
    return states.value[eventId];
  };

  /** Download (and decrypt if needed) a file message.
   *  @param signal — optional AbortSignal. Callers that want the download
   *                  to stop when their scope unmounts (e.g. MediaGrid on
   *                  chat switch) should pass `onScopeDispose`-tied signal.
   *  @param opts.forceRefetch — when true, drops the cached objectUrl,
   *                  revokes the prior blob URL, and re-runs the full
   *                  fetch + decrypt pipeline. Used by the voice-message
   *                  retry button after a watchdog timeout (Session 44). */
  const download = async (
    message: Message,
    signal?: AbortSignal,
    opts: DownloadOpts = {},
  ) => {
    if (!message.fileInfo) return null;

    // Use _key (stable clientId) if available, otherwise fall back to id.
    // This prevents cache misses when id flips from clientId to eventId after send confirmation.
    const cacheKey = message._key || message.id;
    const fileUrl = message.fileInfo.url;
    const unsent = message._key === message.id && message.status === MessageStatus.failed;
    if (fileUrl?.startsWith("blob:") && (message.status === MessageStatus.sending || unsent)) {
      // An unsent local echo has no server URL to download or heal. In
      // particular, remounting a failed voice must not show MissingUrlError.
      const state = getState(cacheKey);
      state.objectUrl = localPreviews.get(cacheKey) ?? fileUrl;
      state.loading = false;
      state.error = null;
      state.errorKind = null;
      if (message.type === MessageType.audio && (unsent || opts.forceRefetch)
        && !localPreviews.has(cacheKey) && isChatDbReady()) {
        // A WebView restart invalidates blob URLs, but the queue keeps the
        // original bytes. Do not overwrite a concurrent server confirmation.
        try {
          const { db, messages } = getChatDb();
          const row = await messages.getByClientId(cacheKey);
          if (row?.localId && !row.eventId && row.roomId === message.roomId) {
            const attachment = await db.attachments.where("messageLocalId").equals(row.localId).first();
            if (attachment?.localBlob && !disposed && !state.loading && state.objectUrl === fileUrl) {
              const url = URL.createObjectURL(attachment.localBlob);
              localPreviews.set(cacheKey, url);
              state.objectUrl = url;
            }
          }
        } catch (e) {
          console.warn("[use-file-download] Could not restore local voice preview:", e);
        }
      }
      return state.objectUrl;
    }

    // forceRefetch — drop the prior cache entry and revoke the old blob URL
    // before re-running the pipeline. Without revoking, the previous
    // objectUrl would leak (no one else holds a reference to it). Also
    // invalidate the persistent media cache so the retry actually re-fetches
    // from the network instead of returning the same stale bytes.
    if (opts.forceRefetch) {
      const previousUrl = cache.get(cacheKey);
      if (previousUrl) {
        try { URL.revokeObjectURL(previousUrl); } catch { /* ignore */ }
      }
      cache.delete(cacheKey);
      cacheRoomIds.delete(cacheKey);
      const mxc = message.fileInfo.url;
      if (mxc) {
        getMediaCache()?.delete(mxc).catch(() => { /* non-fatal */ });
      }
      const existingState = states.value[cacheKey];
      if (existingState) {
        existingState.objectUrl = null;
        existingState.blob = null;
        existingState.error = null;
        existingState.errorKind = null;
      }
    }

    // Already cached
    if (cache.has(cacheKey)) {
      const state = getState(cacheKey);
      state.objectUrl = cache.get(cacheKey)!;
      return state.objectUrl;
    }

    const state = getState(cacheKey);
    if (state.loading) return; // Already downloading

    state.loading = true;
    state.error = null;
    state.errorKind = null;

    // Lazy heal: a row whose fileInfo.url is still blob:/data: after the
    // page reload almost always means confirmMediaSent never ran on the
    // sender side (race with /sync echo, queue catch-path dropped the op,
    // etc.). The event itself does have a real mxc URL on the server —
    // refetch it and patch the row before falling through to
    // downloadAndDecrypt, which would otherwise fast-fail with
    // MissingUrlError and show a misleading "файл повреждён" toast on a
    // message the peer actually received (WEE-40).
    let effectiveFileInfo = message.fileInfo;
    const looksOptimisticAndStale =
      effectiveFileInfo.url !== undefined &&
      (effectiveFileInfo.url.startsWith("blob:") || effectiveFileInfo.url.startsWith("data:")) &&
      message.status !== MessageStatus.sending &&
      // `id` flips from clientId to eventId in localToMessage on
      // confirmSent; `_key` always holds clientId. They differ exactly
      // when a server eventId is known — the only case where heal can
      // hope to succeed.
      message._key !== undefined &&
      message.id !== message._key;
    if (looksOptimisticAndStale) {
      const healed = await tryHealStaleBlobFileInfo(
        message.id,
        message.roomId,
        effectiveFileInfo,
      );
      if (healed) effectiveFileInfo = healed;
    }

    // Fast path: persistent media cache hit (Telegram/WhatsApp-style).
    // Cacheable when the source is a remote URL we can stably key by —
    // any `mxc://` or `http(s)://`. Local schemes (`blob:` / `data:`) are
    // already local bytes the seedLocalUrl path or direct fetch handles
    // for free, so caching them gains nothing and pollutes the index.
    // Cache lookup failures are swallowed: a missing cache layer just falls
    // through to the network path with no user-visible difference.
    const mxc = effectiveFileInfo.url;
    const isCacheableUrl = !!mxc &&
      (mxc.startsWith("mxc://") || mxc.startsWith("http://") || mxc.startsWith("https://"));
    const mediaCache = getMediaCache();
    if (mediaCache && isCacheableUrl) {
      try {
        const cachedBlob = await mediaCache.get(mxc);
        if (cachedBlob) {
          const mimeType = effectiveFileInfo.type || cachedBlob.type || "application/octet-stream";
          const typedBlob = cachedBlob.type === mimeType
            ? cachedBlob
            : new Blob([cachedBlob], { type: mimeType });
          const url = URL.createObjectURL(typedBlob);
          state.objectUrl = url;
          state.blob = typedBlob;
          state.loading = false;
          cache.set(cacheKey, url);
          cacheRoomIds.set(cacheKey, message.roomId);
          return url;
        }
      } catch (cacheErr) {
        console.warn("[use-file-download] media cache read failed:", cacheErr);
      }
    }

    try {
      // Concurrency-pool: cap simultaneous network downloads so a chat full of
      // media doesn't flood the channel / freeze the UI (WEE-71, H2). The
      // permit covers only fetch + decrypt — released before the cache-write
      // and objectUrl plumbing so the pool turns over as fast as possible.
      // Cache hits returned above never reach here, so they bypass the gate.
      const load = async (report: DownloadProgressHandler, stop?: AbortSignal): Promise<Blob> => {
        await mediaDownloadGate.acquire();
        try {
          return await downloadAndDecrypt(
            effectiveFileInfo,
            message.roomId,
            message.senderId,
            message.timestamp,
            stop,
            report,
          );
        } finally {
          mediaDownloadGate.release();
        }
      };
      const report: DownloadProgressHandler = (phase, progress) => applyProgress(state, phase, progress);
      const blob = opts.automatic
        ? await loadAutomatically(cacheKey, message.roomId, load, report)
        : await load(report, signal);
      // The bubble of an earlier visit was waiting for the same file.
      const known = opts.automatic ? cache.get(cacheKey) : undefined;
      if (known) return (state.objectUrl = known);
      const mimeType = effectiveFileInfo.type || "application/octet-stream";
      const typedBlob = new Blob([blob], { type: mimeType });
      const url = URL.createObjectURL(typedBlob);

      state.objectUrl = url;
      state.blob = typedBlob;
      cache.set(cacheKey, url);
      cacheRoomIds.set(cacheKey, message.roomId);

      // Persist decrypted bytes so the next chat-open hits the disk cache
      // instead of re-downloading + re-decrypting. Local schemes have
      // nothing meaningful to persist. Errors here are non-fatal: the
      // user already has their blob URL.
      if (mediaCache && isCacheableUrl) {
        mediaCache.put(mxc!, typedBlob, {
          roomId: message.roomId,
          category: classifyForCache(message.type, mimeType),
          fileName: effectiveFileInfo.name,
        }).catch((err) => {
          console.warn("[use-file-download] media cache write failed:", err);
        });
      }

      return url;
    } catch (e) {
      // User-initiated cancel is not an error for bug reporting — just bail.
      if (e instanceof DOMException && e.name === "AbortError") {
        state.error = null;
        state.errorKind = null;
        return null;
      }
      console.error("[use-file-download] download error:", e);
      state.errorKind = classifyError(e);
      state.error = String(e);
      // Surface a localised toast for our typed transient failures so the
      // user sees a clear "what to do next" message (region/firewall vs.
      // media-gone vs. keys-still-syncing) instead of just an in-bubble
      // retry button. Deduped per (cacheKey, errorKey) so background
      // re-attempts during the same glitch do not spam.
      if (opts.silent) return null;
      surfaceTypedErrorToast(e, cacheKey);
      // Skip auto-report for crypto failures (user-actionable, not a bug) and
      // for duplicates within the dedup window. Manual reporting is still
      // available via the bug-report button in the friendly error UI.
      if (shouldAutoReport(cacheKey, e)) {
        useBugReport().open({ context: tRaw("bugReport.ctx.fileDownload"), error: e });
      }
      return null;
    } finally {
      state.loading = false;
      state.phase = null;
      state.progress = null;
      state.loadedBytes = 0;
    }
  };

  /** Seed a local blob URL (e.g. for pending voice messages) so the player can
   *  start immediately, skipping the download+decrypt pipeline for bytes we
   *  already hold locally.
   *
   *  Seeds ONLY the per-instance reactive `state` — never the long-lived module
   *  `cache`. The optimistic blob is revoked ~5s after `confirmMediaSent`
   *  (sync-engine.ts). If it leaked into `cache`, the post-confirm
   *  `watch → download()` in VoiceMessage.vue would short-circuit on
   *  `cache.has(cacheKey)` and hand the player a *dead* blob URL for the
   *  SENDER's own voice — an eternal loading spinner (#990) or a silent, empty
   *  `<audio>` (#986). The receiver never seeds a blob, so it decrypts the
   *  server copy and plays fine. Keeping the seed instance-local lets the
   *  blob→mxc transition re-download the durable server file (WEE-88). */
  const seedLocalUrl = (cacheKey: string, blobUrl: string) => {
    const state = getState(cacheKey);
    if (state.objectUrl) return;
    state.objectUrl = blobUrl;
    state.loading = false;
    state.error = null;
  };

  /** Download file to device and open with native viewer (Android/iOS)
   *  or trigger browser/Electron save dialog. */
  const saveFile = async (objectUrl: string, fileName: string, mimeType?: string) => {
    if (isNative) {
      await saveFileNative(objectUrl, fileName, mimeType);
      return;
    }

    if (isElectron) {
      const electronAPI = window.electronAPI;
      if (electronAPI?.saveFile) {
        try {
          const response = await fetch(objectUrl);
          const buffer = await response.arrayBuffer();
          await electronAPI.saveFile(fileName, buffer);
          return;
        } catch (e) {
          console.warn("[saveFile] electron IPC failed, falling back to <a>:", e);
        }
      }
    }

    // Web / Electron fallback
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  /** Format file size for display */
  const formatSize = (bytes: number): string => {
    if (bytes === 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + " " + units[i];
  };

  return {
    states: states as Ref<Record<string, FileDownloadState>>,
    getState,
    download,
    seedLocalUrl,
    saveFile,
    formatSize,
  };
}
