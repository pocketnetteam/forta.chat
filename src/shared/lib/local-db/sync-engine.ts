import Dexie from "dexie";
import { buildEditContent } from "./edit-content";
import { mayHaveArrived, type ChatDatabase, type PendingOperation, type LocalMessage, type LocalAttachment } from "./schema";
import type { MessageRepository } from "./message-repository";
import type { RoomRepository } from "./room-repository";
import { getMatrixClientService } from "@/entities/matrix";
import { ENCRYPTION_REQUIRED_NO_KEYS, type PcryptoRoomInstance } from "@/entities/matrix/model/matrix-crypto";
import { buildCallLinkBody } from "@/shared/lib/call-link";
import { buildTransferMessageBody } from "@/shared/lib/bastyon-link";
import { withTimeout } from "@/shared/lib/with-timeout";
import { describeSendError, errorKind, isRefusedByServer } from "./describe-send-error";
import { MediaUploadTimeoutError, mediaUploadTimeoutMs, runWithDeadline, uploadIdleMs } from "./media-upload-deadline";
import { convertOutgoingVoice } from "./outgoing-voice";
import { isNonRetryableUploadError, isUploadFatal, MISSING_ATTACHMENT_ERROR } from "./upload-error";

type GetRoomCryptoFn = (roomId: string) => Promise<PcryptoRoomInstance | undefined>;
type OnChangeCallback = (roomId: string) => void;

const MAX_BACKOFF_MS = 30_000;
const MIN_BACKOFF_MS = 1_000;
/** No attempt is ever scheduled further ahead than this. A longer wait was
 *  written while the device clock was ahead, and must not block the chat until
 *  the corrected clock gets there. */
const MAX_WAIT_MS = 60_000;

/** See SyncEngine.getRoomWait. "keys": the participants' encryption keys are
 *  being fetched from a PocketNet node; "server": the chat server has not
 *  confirmed the message yet. */
export interface RoomWait {
  count: number;
  ageMs: number;
  reason: "keys" | "upload" | "server";
}

/** Give a stalled upload one fresh connection before releasing the room: every
 *  later message of the chat waits behind it. */
const UPLOAD_STALL_ATTEMPTS = 2;

/** A message that failed longer ago than this is not sent on its own when the
 *  network returns: by then the user has usually typed the text again, and the
 *  old copy would arrive as a duplicate, out of context. Manual Retry still works. */
export const AUTO_RETRY_MAX_AGE_MS = 10 * 60_000;

/** The same text sent again while an unsent copy has waited at least this long
 *  is a retyped message, not a deliberate repeat. */
export const DUPLICATE_TEXT_MIN_AGE_MS = 20_000;
/** Up to this length people repeat the same words on purpose. */
const SHORT_ANSWER_LENGTH = 10;

/** Max rooms processed concurrently (WEE-94). Outbound ops stay strictly FIFO
 *  *within* a room (message order is a hard invariant), but a slow room —
 *  heavy encryption, slow link, retry backoff — must not head-of-line block
 *  sends in other rooms. 3 mirrors the `mediaDownloadGate` budget from
 *  use-file-download: enough overlap to hide one stuck room, small enough not
 *  to saturate CPU/network on low-end Android. */
const MAX_CONCURRENT_ROOMS = 3;

/** Re-check interval while the Matrix client is not ready (boot / re-init).
 *  A claimed send op is released back to "pending" WITHOUT counting a retry
 *  and re-polled at this cadence, so messages sent during the not-ready
 *  window queue up and flush once the client is ready instead of failing
 *  instantly or exhausting maxRetries during a slow boot (WEE-85). */
const MATRIX_NOT_READY_RETRY_MS = 1_000;

/** Re-poll interval when the SDK still holds an earlier attempt of the same
 *  send (see isSendInFlight). */
const SEND_IN_FLIGHT_RETRY_MS = 2_000;
/** How long an attempt the SDK still holds may delay the next one, over all
 *  attempts of an op. Starting another minute on each of them kept the room
 *  blocked for minutes. */
const SOFT_WAIT_BUDGET_MS = 60_000;
// Allow for /members (15 s) followed by a profile lookup (45 s).
const ROOM_PREPARATION_TIMEOUT_MS = 65_000;
const ROOM_PREPARATION = "Room preparation";
/** Re-poll while the participants' keys are not known (getusersinfo running,
 *  timed out, or the room itself not loaded yet). Like MATRIX_NOT_READY this
 *  never uses up attempts: it says nothing about the message, and giving up
 *  would let the later messages of the chat overtake it. The keys end the wait
 *  at once (retryKeyFailures); the poll is the fallback and slows down. */
const KEYS_RETRY_MIN_MS = 3_000;
const KEYS_RETRY_MAX_MS = 30_000;
function keysRetryDelay(waitedMs: number): number {
  return Math.min(KEYS_RETRY_MAX_MS, Math.max(KEYS_RETRY_MIN_MS, Math.round(waitedMs / 10)));
}

/** A wait is polled; its log line is repeated this often at most. */
const WAIT_LOG_INTERVAL_MS = 60_000;
/** Log a room preparation that took longer than this. */
const SLOW_PREPARATION_MS = 2_000;
/** Matches the error MatrixClientService throws when a retry finds the SDK
 *  still sending that txnId (SEND_IN_FLIGHT_ERROR in entities/matrix
 *  send-transport.ts; matched by name so this layer needs no import from it). */
function isSendInFlight(e: unknown): boolean {
  return e instanceof Error && e.name === "SendInFlightError";
}

function isPreparationTimeout(e: unknown): boolean {
  return (e instanceof Error ? e.message : String(e)).includes(`${ROOM_PREPARATION} timed out`);
}

/** ensureMembers / canBeEncrypt refused the send because keys are not ready. */
function isKeysNotReady(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return (
    msg.includes(ENCRYPTION_REQUIRED_NO_KEYS)
    || msg.includes("participant keys not loaded")
    || isPreparationTimeout(e)
  );
}

/** A text can carry limits in its payload, so that they outlive a restart (a
 *  Bastywin pairing code has both):
 *  `expiresAt` — of no use later: it leaves the outbox and the chat, unsent;
 *  `encryptedOnly` — waits for the keys in every room, whatever the room allows. */
function hasExpired(op: PendingOperation): boolean {
  const { expiresAt } = op.payload;
  return typeof expiresAt === "number" && Date.now() >= expiresAt;
}

/** Outbound message-creating ops whose transport status is mirrored onto the
 *  room's `lastMessageLocalStatus` (chat-list preview, WEE-64). Edit/reaction/
 *  delete/vote ops mutate an existing message and must never overwrite the
 *  preview badge. */
const SEND_OPS: ReadonlySet<PendingOperation["type"]> = new Set([
  "send_message",
  "send_file",
  "send_transfer",
  "send_poll",
]);

/** Ops that may be repeated without the user: their transaction ID makes the
 *  server drop a copy, or doing it twice changes nothing. Polls, votes and
 *  reactions, queued only by older builds, have neither. */
const REPEATABLE_OPS: ReadonlySet<PendingOperation["type"]> = new Set([
  "send_message",
  "send_file",
  "send_transfer",
  "edit_message",
  "delete_message",
  "remove_reaction",
]);

/** Why a failed op waits for the user's Retry, or null when it may go again on
 *  its own. An edit has no age limit: it offers no Retry, and the sender's chat
 *  already shows the new text. */
function needsUser(op: PendingOperation): string | null {
  if (!REPEATABLE_OPS.has(op.type)) return "could arrive twice";
  if (op.errorMessage === MISSING_ATTACHMENT_ERROR) return "file is gone";
  if (isRefusedByServer(op.errorMessage)) return "refused by the server";
  if (SEND_OPS.has(op.type) && Date.now() - (op.failedAt ?? op.createdAt) > AUTO_RETRY_MAX_AGE_MS) return "too old";
  return null;
}

/** At most ten entries, so that a log line stays a line. */
function shortList(items: string[]): string {
  if (items.length === 0) return "none";
  return items.slice(0, 10).join(",") + (items.length > 10 ? `,+${items.length - 10}` : "");
}

/** Dexie throws this when tests (or logout) close the DB while async engine
 *  bookkeeping is still in flight. Swallowing it avoids vitest unhandled
 *  rejections without masking real transport failures. */
function isDbClosedError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "DatabaseClosedError") return true;
  if (e.message.includes("Database has been closed")) return true;
  const inner = (e as { inner?: Error }).inner;
  return inner?.name === "DatabaseClosedError"
    || (inner?.message?.includes("Database has been closed") ?? false);
}

/** Watchdog tick interval. The watchdog is a safety net for cases where the
 *  connectivity layer fails to deliver a "back online" signal — most commonly
 *  Android WebView after device sleep+wake, where `window.online` may never
 *  fire even though `navigator.onLine` has already flipped to true. Once per
 *  tick we look for stuck pending ops and resume the queue if the underlying
 *  network is actually available. */
const WATCHDOG_INTERVAL_MS = 30_000;

/** Lease on a claimed ("syncing") op. Under per-room claims (WEE-94) a
 *  stranded "syncing" row — crashed sibling tab, unexpected rejection —
 *  blocks its whole room, not just itself, so the watchdog releases claims
 *  older than this back to "pending". Must comfortably exceed the slowest
 *  step that does not renew it: media encrypt (30s) + send event (20s). The
 *  upload phase can run for up to 30 min on a large file, so it renews the
 *  lease every LEASE_RENEW_INTERVAL_MS while it runs. */
const SYNCING_LEASE_MS = 6 * 60_000;
const LEASE_RENEW_INTERVAL_MS = 60_000;

/** Per-phase media pipeline timeouts. Splitting one 5-minute cap into
 *  per-phase caps lets retries surface phase-specific failures (e.g. crypto
 *  hang vs. upload stall) instead of a generic "timed out" after 5 min. */
const MEDIA_ENCRYPT_TIMEOUT_MS = 30_000;
// Upload phase deadline scales with file size: see media-upload-deadline.ts.
/** Cap on ONE send-event PUT through the SDK (text, edit, transfer and the
 *  media path alike). The SDK's own fetch deadline (SEND_EVENT_NETWORK_TIMEOUT_MS,
 *  15 s) only bounds the HTTP request — not scheduler queue waits, rate-limit
 *  backoffs or SDK-side encryption — so a wedged sendEvent promise needs this
 *  outer cap or the op sits in "syncing" forever. */
const SEND_EVENT_TIMEOUT_MS = 20_000;
/** Cap on text-message encryption (syncSendMessage / syncEditMessage /
 *  syncSendTransfer). Mirrors MEDIA_ENCRYPT_TIMEOUT_MS: the crypto worker can
 *  die silently on Android WebView and the bridge only rejects after its own
 *  liveness timeout (WORKER_REQUEST_TIMEOUT_MS, 20 s) — without this cap a
 *  hung `encryptEvent` would wedge the op in "syncing", the 6-minute lease
 *  would just restart the same hang, and the room's FIFO would block every
 *  later message behind an eternal "sending" spinner with no failed badge. */
const MESSAGE_ENCRYPT_TIMEOUT_MS = 30_000;

/** Throttle for upload-progress Dexie writes. A 20MB upload over a slow
 *  link produces hundreds of progress callbacks per second; unthrottled
 *  writes saturate the IDB lock on older Android WebViews. Always flush
 *  the terminal "100%" so the UI never sticks at 97%. */
const UPLOAD_PROGRESS_WRITE_INTERVAL_MS = 500;

function makeThrottledProgress(
  write: (percent: number) => void,
): (p: { loaded: number; total: number }) => void {
  let lastWriteAt = 0;
  let lastPercent = -1;
  return (progress) => {
    const percent =
      progress.total > 0
        ? Math.round((progress.loaded / progress.total) * 100)
        : 0;
    const now = Date.now();
    const isFinal = percent === 100 && lastPercent !== 100;
    if (!isFinal && now - lastWriteAt < UPLOAD_PROGRESS_WRITE_INTERVAL_MS) return;
    if (percent === lastPercent) return;
    lastWriteAt = now;
    lastPercent = percent;
    write(percent);
  };
}

function computeBackoff(retries: number): number {
  const base = Math.min(MIN_BACKOFF_MS * 2 ** retries, MAX_BACKOFF_MS);
  return base + Math.random() * Math.min(base * 0.5, 5_000);
}

/** Short, in-attempt backoff for the upload sub-step (forta-bugs#831 /
 *  #725 / #423 / WEE-50). Network blips on flaky Android cell links lose
 *  the first POST to the media repo even when the rest of the pipeline is
 *  fine; without an in-line retry the whole op fails and the user waits
 *  out the engine-level 1-30s backoff. Three quick attempts cover the
 *  vast majority of single-packet drops within ~6 s before falling back
 *  to the queue-level retry logic. Delays kept in ms. */
const UPLOAD_RETRY_DELAYS_MS = [500, 1500, 4000] as const;

/** AbortSignal-aware sleep. Resolves after `ms` or rejects immediately on
 *  abort — the latter is important so `cancelMediaUpload` can interrupt the
 *  backoff between attempts instead of forcing the user to wait out the
 *  4-second tail. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Upload cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Upload cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wrap `matrixService.uploadContent` with short in-attempt retries.
 *  See `UPLOAD_RETRY_DELAYS_MS` for the rationale. Returns the mxc:// URL
 *  emitted by the final successful attempt. Throws the LAST error if every
 *  attempt fails so the engine-level retry loop can take over with its
 *  longer backoff.
 *
 *  Total: 1 initial attempt + UPLOAD_RETRY_DELAYS_MS.length retries. */
async function uploadWithRetry(
  upload: () => Promise<string>,
  signal: AbortSignal,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
    if (signal.aborted) throw new DOMException("Upload cancelled", "AbortError");
    if (attempt > 0) {
      await sleep(UPLOAD_RETRY_DELAYS_MS[attempt - 1], signal);
    }
    try {
      return await upload();
    } catch (e) {
      lastErr = e;
      if (isUploadFatal(e)) throw e;
    }
  }
  throw lastErr;
}

/** The upload an earlier attempt of this send already finished, if any: the
 *  attachment is marked "uploaded" only after the media repo returned its URL,
 *  and the secrets recorded at that point are the ones that file was
 *  encrypted with. */
function reusableUpload(
  attachment: LocalAttachment,
): { url: string; secrets: Record<string, unknown> | undefined } | null {
  if (attachment.status !== "uploaded" || !attachment.remoteUrl) return null;
  return { url: attachment.remoteUrl, secrets: attachment.encryptionSecrets };
}

/**
 * SyncEngine processes pending operations (outbound queue).
 *
 * Lifecycle:
 *   1. User action → MessageRepository writes to local DB + creates PendingOp
 *   2. SyncEngine.processQueue() picks up ops — strictly FIFO within a room,
 *      up to MAX_CONCURRENT_ROOMS rooms in parallel (WEE-94)
 *   3. Each op: encrypt if needed → call Matrix API → update local message status
 *   4. On failure: exponential backoff + retry, or mark as "failed"
 *
 * The engine is connectivity-aware: `setOnline(false)` pauses processing,
 * `setOnline(true)` resumes.
 */
export class SyncEngine {
  /** True while the claim loop in processTick is running. Serializes claiming
   *  (op execution itself runs concurrently per room — see `activeRooms`). */
  private processing = false;
  /** Rooms with an op currently executing in THIS engine instance. Bounded by
   *  MAX_CONCURRENT_ROOMS; claimDueOp skips these rooms so per-room FIFO holds. */
  private activeRooms = new Set<string>();
  /** A kick arrived while the claim loop was running. processTick re-runs the
   *  loop once after it finishes so a room freed mid-loop is not stranded
   *  until the watchdog. */
  private rekick = false;
  private online = true;
  private scheduled = false;
  private disposed = false;
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  /** Epoch ms when the pending scheduledTimer fires; lets kickScheduler pull
   *  an existing far-future wake (retry backoff) forward for new work. */
  private scheduledAt = 0;
  /** Watchdog interval handle. Drains stuck queues even when no
   *  connectivity transition signal arrives (Android WebView sleep+wake). */
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  /** AbortControllers for in-flight media uploads, keyed by clientId.
   *  Populated by syncSendFile at the start of each execution, drained in
   *  its finally block. cancelMediaUpload() signals through this map to
   *  abort a running upload mid-flight. */
  private activeUploads = new Map<string, AbortController>();
  /** Becomes true the first time setOnline() is called with `true`.
   *  Guards against the "app started offline from a previous session and
   *  wakes up online without ever seeing setOnline(false)" case, where
   *  wasOffline would be `false` and failed ops would never get retried. */
  private hasSeenFirstOnline = false;
  /** Number of the /sync outage going on, 0 while /sync works. It ends only when
   *  a /sync completes: a CATCHUP in between must not hide it. See noteSyncState. */
  private outage = 0;
  private outageCount = 0;
  /** A /sync completed in this session. */
  private hasSeenSync = false;
  /** Rooms whose sends wait for the participants' encryption keys. */
  private roomsWaitingForKeys = new Set<string>();
  /** The wait last logged per room, see logWait. */
  private loggedWaits = new Map<string, { what: string; at: number }>();
  private getRoomCrypto: GetRoomCryptoFn;
  private onChange?: OnChangeCallback;
  /** Takes the row of a text whose time is over out of the chat: EventWriter's part. */
  onExpired?: (clientId: string) => Promise<unknown>;

  constructor(
    private db: ChatDatabase,
    private messageRepo: MessageRepository,
    private roomRepo: RoomRepository,
    getRoomCrypto: GetRoomCryptoFn,
    onChange?: OnChangeCallback,
  ) {
    this.getRoomCrypto = getRoomCrypto;
    this.onChange = onChange;
    messageRepo.onLateEcho = (clientId) => {
      // Reported from inside the transaction that stores the echo.
      Dexie.ignoreTransaction(() => this.sendLateChange(clientId)).catch((e) => {
        if (!this.disposed && !isDbClosedError(e)) console.warn("[SyncEngine] late echo not handled:", e);
      });
    };
    this.startWatchdog();
  }

  /** Update online/offline state. Resumes queue on reconnect and
   *  re-arms any operations that died as "failed" while we were offline so
   *  the user does not have to tap Retry manually after coming back online.
   *  `switched`: a direct change from Wi-Fi to mobile data, or back. The device
   *  was never offline, but whatever failed did so on the old connection. */
  setOnline(isOnline: boolean, switched = false): void {
    if (isOnline) this.goOnline(switched ? "network switched" : null);
    else this.online = false;
  }

  /** What /sync says about the chat server. A server, proxy or Tor outage leaves
   *  the device "online", so no connectivity change ever ends it: a completed
   *  /sync is the proof that requests get through again. */
  noteSyncState(state: string, fromCache = false): void {
    if (state === "ERROR" || state === "RECONNECTING") {
      if (this.outage) return;
      this.outage = ++this.outageCount;
      // /sync notices an outage up to two minutes late. What was given up in the
      // meantime goes back to its place in the chat and waits like the rest.
      this.rearm("/sync fails");
      return;
    }
    if (state !== "SYNCING" || fromCache) return;
    const reason = this.outage ? "/sync recovered" : this.hasSeenSync ? null : "first /sync";
    this.outage = 0;
    this.hasSeenSync = true;
    this.goOnline(reason);
  }

  /** `reason`: re-arm even though the engine never saw the connection go. */
  private goOnline(reason: string | null): void {
    const wasOffline = !this.online;
    this.online = true;

    // Re-arm on BOTH: the offline→online edge, AND the very
    // first online signal after construction. The second case matters because
    // this.online is initialized to `true` — so a fresh instance whose first
    // incoming signal is `setOnline(true)` would otherwise see wasOffline=false
    // and skip retrying any failed ops carried over from a previous session.
    const isFirst = !this.hasSeenFirstOnline;
    this.hasSeenFirstOnline = true;
    const why = wasOffline ? "online again" : reason ?? (isFirst ? "first connection" : null);
    if (why) this.rearm(why);
  }

  private rearm(reason: string): void {
    // Fire-and-forget — retryAllFailed itself calls processQueue().
    // NOTE: we intentionally do NOT call recoverStrandedOps() here because
    // it has a race with an already-in-flight processQueue() (it could
    // reset a "syncing" op that's mid-execution). Callers own that ordering:
    // run it before processQueue(), or pass the snapshotStrandedOpIds()
    // whitelist when deferring it past queue start (WEE-97).
    this.retryAllFailed(reason).catch((e) => {
      if (this.disposed || isDbClosedError(e)) return;
      console.warn("[SyncEngine] retryAllFailed on reconnect failed:", e);
      this.processQueue();
    });
  }

  /**
   * Snapshot the ids of ops currently stranded in "syncing" — carried over
   * from a previous session (crash mid-send). Indexed lookup over a handful
   * of rows, NOT a table scan.
   *
   * WEE-97: recovery is deferred until after the chat list is interactive,
   * but processQueue() starts immediately and marks in-flight ops "syncing".
   * Taking this snapshot at startup (before processQueue) lets the deferred
   * recoverStrandedOps(onlyIds) reset only genuinely stranded ops, never an
   * op this session has since claimed.
   */
  async snapshotStrandedOpIds(): Promise<number[]> {
    const ids = await this.db.pendingOps
      .where("status")
      .equals("syncing")
      .primaryKeys();
    return ids as number[];
  }

  /**
   * Recover operations stranded in "syncing" state (e.g. after app crash mid-send).
   * Resets them back to "pending" so processQueue() will pick them up.
   *
   * Ordering contract: either call once at startup BEFORE processQueue(), or
   * — when deferred past processQueue() start (WEE-97) — pass the `onlyIds`
   * snapshot taken at startup via snapshotStrandedOpIds() so ops claimed by
   * the live queue in the meantime are never reset mid-flight.
   */
  async recoverStrandedOps(onlyIds?: number[]): Promise<void> {
    let stranded = await this.db.pendingOps
      .where("status")
      .equals("syncing")
      .toArray();

    if (onlyIds) {
      const allow = new Set(onlyIds);
      stranded = stranded.filter((op) => op.id != null && allow.has(op.id));
    }

    if (stranded.length === 0) return;

    console.info(`[SyncEngine] Recovering ${stranded.length} stranded "syncing" ops`);

    for (const op of stranded) {
      if (await this.finishConfirmedSend(op)) {
        await this.db.pendingOps.delete(op.id!);
        continue;
      }
      await this.db.pendingOps.update(op.id!, {
        status: "pending",
        retries: 0,
        attempted: mayHaveArrived(op),
      });
      // Only the op is claimed. The message remains pending, or a concurrent
      // /sync has already confirmed it. Never revert that acknowledgement.
    }
  }

  /** Set the callback invoked after a successful sync operation */
  setOnChange(cb: OnChangeCallback): void {
    this.onChange = cb;
  }

  /**
   * Snapshot of the outbound queue used by the UI banner to detect stuck sends.
   *
   * `oldestPendingAgeMs` is `null` when the queue has no due ops. When it is
   * large the UI can warn the user that something is wedged — e.g. crypto
   * never resolved or media server is unreachable — instead of leaving them
   * staring at "sending…" forever.
   *
   * Why exposed as a polled snapshot and not a Dexie live-query:
   *  - The caller (status banner) is allowed to be eventually consistent;
   *    polling once every few seconds is cheaper than a hot live-query that
   *    fires on every progress write.
   *  - Keeps the SyncEngine's public surface minimal — Dexie tables are
   *    internal state.
   */
  async getQueueHealth(): Promise<{
    pendingCount: number;
    failedCount: number;
    syncingCount: number;
    oldestPendingAgeMs: number | null;
  }> {
    const [pending, failed, syncing] = await Promise.all([
      this.db.pendingOps.where("status").equals("pending").toArray(),
      this.db.pendingOps.where("status").equals("failed").count(),
      this.db.pendingOps.where("status").equals("syncing").count(),
    ]);
    const now = Date.now();
    let oldest: number | null = null;
    for (const op of pending) {
      const created = op.createdAt ?? op.lastAttemptAt ?? now;
      const age = now - created;
      if (oldest === null || age > oldest) oldest = age;
    }
    return {
      pendingCount: pending.length,
      failedCount: failed,
      syncingCount: syncing,
      oldestPendingAgeMs: oldest,
    };
  }

  /** Why the outgoing messages of one room are still waiting, or null when none
   *  is. Polled by the outbox banner, like getQueueHealth. */
  async getRoomWait(roomId: string): Promise<RoomWait | null> {
    const ops = await this.db.pendingOps.where("[roomId+createdAt]")
      .between([roomId, 0], [roomId, Number.MAX_SAFE_INTEGER], true, true)
      .filter(op => SEND_OPS.has(op.type) && (op.status === "pending" || op.status === "syncing"))
      .toArray();
    if (ops.length === 0) return null;
    const reason = this.roomsWaitingForKeys.has(roomId) ? "keys"
      : ops.some(op => this.activeUploads.has(op.clientId)) ? "upload" : "server";
    return { count: ops.length, ageMs: Date.now() - ops[0].createdAt, reason };
  }

  // ---------------------------------------------------------------------------
  // Queue processing
  // ---------------------------------------------------------------------------

  /**
   * Kick the claim loop. Each tick claims due ops — at most one in-flight op
   * per room, at most MAX_CONCURRENT_ROOMS rooms in parallel (WEE-94) — and
   * executes them concurrently. Within a room, order is strictly FIFO: only
   * the room's head op is ever claimed, so a retrying head blocks its own
   * room (message order is a hard invariant) but never other rooms.
   *
   * External callers use the public `processQueue()` which is a thin wrapper
   * kicking off the first tick without double-scheduling.
   */
  async processQueue(): Promise<void> {
    this.kickScheduler(0);
  }

  /**
   * Fully stop the engine: clear scheduled wake-up timers and refuse further
   * ticks. Intended for shutdown and tests.
   */
  dispose(): void {
    this.disposed = true;
    this.online = false;
    if (this.scheduledTimer !== null) {
      clearTimeout(this.scheduledTimer);
      this.scheduledTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.scheduled = false;
  }

  // ---------------------------------------------------------------------------
  // Watchdog — last-resort recovery when no connectivity signal arrives
  // ---------------------------------------------------------------------------

  private startWatchdog(): void {
    if (this.watchdogTimer || this.disposed) return;
    this.watchdogTimer = setInterval(() => {
      if (this.disposed) return;
      this.watchdogCheck().catch((e) =>
        console.warn("[SyncEngine] watchdog tick failed:", e),
      );
    }, WATCHDOG_INTERVAL_MS);
  }

  /**
   * Per-tick safety check. Three states matter:
   *  1. No queued work — nothing to do.
   *  2. Engine thinks it is offline but `navigator.onLine` is true — the
   *     connectivity transition was missed (Android sleep+wake bug);
   *     force `setOnline(true)` so retryAllFailed + processQueue run.
   *  3. Engine is online but scheduler is idle — probably a race where a
   *     wake-up timer was cleared; kick a fresh tick.
   */
  private async watchdogCheck(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.releaseExpiredClaims();

      const pending = await this.db.pendingOps
        .where("status")
        .anyOf(["pending", "syncing"])
        .count();
      if (pending === 0) return;

      if (!this.online) {
        if (typeof navigator !== "undefined" && navigator.onLine) {
          console.info(
            `[SyncEngine] watchdog: ${pending} ops stuck while navigator.onLine=true, forcing setOnline(true)`,
          );
          this.setOnline(true);
        }
        return;
      }

      if (!this.scheduled && !this.processing) {
        this.kickScheduler(0);
      }
    } catch (e) {
      if (this.disposed || isDbClosedError(e)) return;
      console.warn("[SyncEngine] watchdog tick failed:", e);
    }
  }

  /** Release "syncing" claims whose lease expired (WEE-94 self-heal). A row
   *  stranded by a crashed sibling tab or a failed bookkeeping write blocks
   *  its whole room under per-room claims, and recoverStrandedOps only runs
   *  at startup — so the watchdog sweeps expired leases each tick. Rooms
   *  with a live worker in THIS engine are skipped: their op is legitimately
   *  in flight even if (pathologically) past the lease. Retries are NOT
   *  incremented — recovery is not a transport failure. */
  private async releaseExpiredClaims(): Promise<void> {
    if (this.disposed) return;
    const now = Date.now();
    let expired: PendingOperation[];
    try {
      expired = await this.db.pendingOps
        .where("status")
        .equals("syncing")
        .filter(
          (op) =>
            !this.activeRooms.has(op.roomId) &&
            // Far in the future: the clock was ahead and has been corrected.
            Math.abs(now - (op.lastAttemptAt ?? op.createdAt ?? 0)) >= SYNCING_LEASE_MS,
        )
        .toArray();
    } catch (e) {
      if (this.disposed || isDbClosedError(e)) return;
      throw e;
    }
    if (expired.length === 0) return;

    console.info(
      `[SyncEngine] watchdog: releasing ${expired.length} expired "syncing" claim(s)`,
    );
    for (const op of expired) {
      try {
        await this.db.pendingOps.update(op.id!, {
          status: "pending",
          nextAttemptAt: Date.now(),
          attempted: mayHaveArrived(op),
        });
      } catch (e) {
        if (this.disposed || isDbClosedError(e)) return;
        throw e;
      }
    }
  }

  /** Schedule processTick after `delayMs` unless a tick is already pending.
   *  A kick that arrives while the claim loop itself is running is deferred
   *  via `rekick` (not dropped) — the loop re-runs once after finishing, so
   *  a room freed by a just-completed worker is picked up immediately. */
  private kickScheduler(delayMs: number): void {
    if (this.disposed || !this.online) return;
    if (this.processing) {
      this.rekick = true;
      return;
    }
    const fireAt = Date.now() + Math.max(0, delayMs);
    if (this.scheduled) {
      // A timer is already pending. Keep it if it fires soon enough;
      // otherwise pull it forward — e.g. a fresh send enqueued while the
      // only pending timer is a 30s backoff wake must process immediately,
      // not wait out the backoff (or the 30s watchdog).
      if (fireAt >= this.scheduledAt) return;
      if (this.scheduledTimer !== null) {
        clearTimeout(this.scheduledTimer);
        this.scheduledTimer = null;
      }
    }
    this.scheduled = true;
    this.scheduledAt = fireAt;
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      this.processTick();
    }, Math.max(0, delayMs));
  }

  /**
   * Claim loop (WEE-94): claim due ops from distinct rooms until either no
   * claimable op remains or MAX_CONCURRENT_ROOMS workers are in flight.
   * Each claimed op is executed concurrently via runClaimedOp; its completion
   * frees the room and kicks the scheduler again.
   */
  private async processTick(): Promise<void> {
    this.scheduled = false;
    if (this.disposed || this.processing || !this.online) return;
    this.processing = true;

    let nextRetryDelay: number | null = null; // smallest remaining wait

    try {
      while (
        !this.disposed &&
        this.online &&
        this.activeRooms.size < MAX_CONCURRENT_ROOMS
      ) {
        // Taken before the claim pass: every pending op due after this
        // moment either was not due for the claim or turned due since, and
        // the wake-up lookup below must still see it.
        const claimStartedAt = Date.now();
        // Claim the head op of a free room transactionally so concurrent
        // engines (multi-tab) can't both pick the same record.
        const op = await this.claimDueOp();

        if (!op) {
          // Nothing claimable right now — check whether an op is scheduled
          // for later so we can set a wake-up timer in the finally block.
          nextRetryDelay = await this.findNextRetryDelay(claimStartedAt);
          break;
        }

        this.activeRooms.add(op.roomId);
        // Deliberately NOT awaited — rooms run in parallel. Errors are fully
        // handled inside runClaimedOp; the finally here only frees the slot.
        void this.runClaimedOp(op).finally(() => {
          this.activeRooms.delete(op.roomId);
          // Re-check the queue: this room is free again, and the op may have
          // scheduled a retry whose wake-up needs (re)computing.
          this.kickScheduler(0);
        });
      }
    } catch (e) {
      // processTick runs from a bare setTimeout, so a rejection here would be
      // unhandled. The DB closing mid-claim (logout, dispose) is expected; any
      // other failure leaves the ops queued for the watchdog to re-kick.
      if (!this.disposed && !isDbClosedError(e)) {
        console.warn("[SyncEngine] queue tick failed:", e);
      }
    } finally {
      this.processing = false;
      if (this.online && !this.disposed) {
        if (this.rekick) {
          // A worker finished (or new work arrived) mid-loop; re-run now.
          this.rekick = false;
          this.kickScheduler(0);
        } else if (nextRetryDelay !== null) {
          // No due ops but a retry is scheduled for later. Set a single
          // wake-up timer so that retry is actually attempted.
          this.scheduleWake(nextRetryDelay);
        }
      }
    }
  }

  /**
   * Execute one claimed op and persist the outcome. Never rejects — a
   * rejection escaping the spawn site's `.finally()` would surface as an
   * unhandled promise rejection AND leave the op stuck in "syncing",
   * blocking its whole room under per-room claims. Bookkeeping failures
   * (Dexie closed during a logout race, quota errors) are caught here and
   * the claim is released best-effort; the watchdog's SYNCING_LEASE_MS
   * recovery is the backstop when even the release write fails.
   */
  private async runClaimedOp(op: PendingOperation): Promise<void> {
    try {
      await this.processClaimedOp(op);
    } catch (e) {
      if (this.disposed || isDbClosedError(e)) return;
      console.warn("[SyncEngine] op bookkeeping failed, releasing claim:", e);
      try {
        await this.db.pendingOps.update(op.id!, {
          status: "pending",
          nextAttemptAt: Date.now() + MIN_BACKOFF_MS,
        });
      } catch {
        // DB is gone (logout/teardown race) — nothing to release; a future
        // engine instance recovers the row via recoverStrandedOps / lease.
      }
    }
  }

  /**
   * One claimed op: readiness gate → execute → persist success/failure.
   * Runs concurrently — one in-flight instance per room, bounded by
   * MAX_CONCURRENT_ROOMS. Transport errors are handled internally
   * (backoff / failed); only bookkeeping failures propagate to runClaimedOp.
   */
  private async processClaimedOp(op: PendingOperation): Promise<void> {
    // Deleted (or replaced by a newer edit) between the claim and now, or while
    // an earlier attempt was failing: do not send it.
    const startedAt = Date.now();
    if (await this.dropIfObsolete(op, startedAt)) return;

    // Matrix-readiness gate (WEE-85): during the boot / re-init window the
    // client object isn't ready (`isReady()` false). Sending now would throw
    // and burn a retry, so instead release the op back to "pending" WITHOUT
    // counting a retry and reschedule a short re-poll. The op flushes once
    // the client is ready — mirroring how `online` gates the whole loop.
    // Real failures still surface via maxRetries once the client is ready.
    // NOTE: recovery is intentionally poll-based (the released op's
    // nextAttemptAt drives a re-poll via findNextRetryDelay, backed by the
    // watchdog) — there is no `onReady` event that re-kicks the scheduler
    // when Matrix becomes ready.
    if (!this.isMatrixReady()) {
      if (this.disposed) return;
      try {
        await this.db.pendingOps.update(op.id!, {
          status: "pending",
          nextAttemptAt: Date.now() + MATRIX_NOT_READY_RETRY_MS,
        });
      } catch (e) {
        if (this.disposed || isDbClosedError(e)) return;
        throw e;
      }
      this.logWait(op, "chat client not connected", MATRIX_NOT_READY_RETRY_MS);
      return;
    }

    // A wait is polled: logWait speaks for it, not one "start" per poll.
    if (!op.softWaitMs) this.trace(op, "start", startedAt);
    const outageAtStart = this.outage;

    try {
      // A late echo can arrive during backoff or while the app was closed.
      if (!(await this.finishConfirmedSend(op))) await this.executeOperation(op);
      if (this.disposed) return;
      await this.sendLateChange(op.clientId);
      await this.db.pendingOps.delete(op.id!);
      this.loggedWaits.delete(op.roomId);
      this.trace(op, "done", startedAt);
      this.onChange?.(op.roomId);
    } catch (e) {
      if (this.disposed) return;

      // A confirmed echo wins even over an SDK "still sending" result.
      if (await this.finishConfirmedSend(op)) {
        await this.sendLateChange(op.clientId);
        await this.db.pendingOps.delete(op.id!);
        this.loggedWaits.delete(op.roomId);
        this.trace(op, "done, confirmed by /sync", startedAt);
        this.onChange?.(op.roomId);
        return;
      }

      if (await this.dropIfObsolete(op, startedAt)) return;
      if (await this.waitWithoutAttempt(op, e)) return;

      try {
        const errorText = describeSendError(e);
        const isRefused = isRefusedByServer(errorText);
        // /sync failed all through this attempt: that says nothing about the op.
        const isCounted = isRefused || !this.outage || this.outage !== outageAtStart;
        const retries = op.retries + (isCounted ? 1 : 0);
        const logCtx = {
          type: op.type,
          roomId: op.roomId,
          clientId: op.clientId,
          attempt: retries,
          maxRetries: op.maxRetries,
          error: errorText,
        };
        const isUpload = op.type === "send_file";
        const maxAttempts = isUpload && e instanceof MediaUploadTimeoutError
          ? Math.min(UPLOAD_STALL_ATTEMPTS, op.maxRetries) : op.maxRetries;
        // During an outage the op keeps its place in the chat until /sync
        // recovers. Only an upload can still run out of attempts: on a link that
        // comes and goes it would hold the later texts of its chat for good.
        const isSpent = this.outage && !isRefused
          ? isUpload && retries > maxAttempts
          : retries >= maxAttempts;
        // 413 / auth / quota: retrying the same bytes against the same
        // nginx limit only prolongs the upload spinner. Fail the op and
        // the bubble on the first hit.
        if (isSpent || isNonRetryableUploadError(e)) {
          console.error("[SyncEngine] op failed, giving up:", logCtx, e);
          this.trace(op, `gave up after ${retries} attempts (${errorKind(e)})`, startedAt);
          await this.db.pendingOps.update(op.id!, {
            status: "failed",
            retries,
            errorMessage: errorText,
            lastAttemptAt: Date.now(),
            failedAt: op.failedAt ?? Date.now(),
          });
          await this.markMessageFailed(op, errorText);
          this.onChange?.(op.roomId);
        } else {
          const delay = computeBackoff(isCounted ? retries : op.maxRetries);
          // An outage can last for hours: there logWait speaks once a minute.
          if (isCounted) console.warn("[SyncEngine] op attempt failed, will retry:", { ...logCtx, retryInMs: delay }, e);
          this.logWait(op, `${errorKind(e)}${this.outage ? ", /sync fails too" : ""}`, delay);
          await this.db.pendingOps.update(op.id!, {
            status: "pending",
            retries,
            lastAttemptAt: Date.now(),
            nextAttemptAt: Date.now() + delay,
          });
          // We don't `await sleep(delay)` here — ops in other rooms must
          // proceed immediately. The delay is tracked via nextAttemptAt in the
          // DB; the post-completion kick recomputes the wake-up timer. Note
          // that within THIS room the retrying op stays the head, so later
          // messages in the room wait for it — FIFO order is a hard invariant.
        }
      } catch (bookkeepingErr) {
        if (this.disposed || isDbClosedError(bookkeepingErr)) return;
        throw bookkeepingErr;
      }
    }
  }

  /** The user deleted or edited a message that might already be on the server.
   *  Its event ID is known now: do the same there. */
  private async sendLateChange(clientId: string): Promise<void> {
    const before = await this.messageRepo.getByClientId(clientId);
    if (!before?.redactWhenConfirmed && !before?.editWhenConfirmed) return;
    await this.db.transaction("rw", [this.db.messages, this.db.pendingOps], async () => {
      const msg = await this.messageRepo.getByClientId(clientId);
      if (!msg?.eventId || !msg.localId) return;
      const { eventId, roomId } = msg;
      const change = msg.redactWhenConfirmed ? "deleted" : msg.editWhenConfirmed && !msg.softDeleted ? "edited" : null;
      if (change === "deleted") await this.enqueue("delete_message", roomId, { eventId });
      if (change === "edited") await this.enqueue("edit_message", roomId, { eventId, newContent: msg.content });
      if (change) console.info(`[SyncEngine] ${change} here before it was confirmed: room=${roomId} event=${eventId}`);
      await this.db.messages.update(msg.localId, { redactWhenConfirmed: undefined, editWhenConfirmed: undefined });
    });
  }

  private async dropIfObsolete(op: PendingOperation, startedAt: number): Promise<boolean> {
    const isLate = hasExpired(op);
    if (!isLate && !(await this.isObsolete(op))) return false;
    if (isLate) await this.onExpired?.(op.clientId);
    await this.db.pendingOps.delete(op.id!);
    this.trace(op, isLate ? "dropped, its time is over" : "dropped, deleted or replaced", startedAt);
    this.onChange?.(op.roomId);
    return true;
  }

  /** An op nobody wants any more: it was taken back, its message was deleted, or
   *  the text of this edit has been replaced since, here or on another device. */
  private async isObsolete(op: PendingOperation): Promise<boolean> {
    if (!(await this.db.pendingOps.get(op.id!))) return true;
    if (SEND_OPS.has(op.type) && op.clientId) {
      return !!(await this.messageRepo.getByClientId(op.clientId))?.softDeleted;
    }
    if (op.type !== "edit_message") return false;
    if (await this.newerEdit(op)) return true;
    const { eventId, newContent } = op.payload as { eventId: string; newContent: string };
    const target = await this.messageRepo.getByEventId(eventId);
    if (!target) return false;
    return target.softDeleted || !!target.deleted
      || (target.content !== newContent && (target.lastEditTs ?? 0) > op.createdAt);
  }

  private newerEdit(op: PendingOperation): Promise<PendingOperation | undefined> {
    return this.db.pendingOps.where("id").above(op.id!)
      .filter(other => other.type === "edit_message" && other.roomId === op.roomId
        && other.payload.eventId === op.payload.eventId).first();
  }

  /** Waits that say nothing about the message itself: keys still on their way,
   *  or an earlier attempt the SDK has not finished. Such a wait leaves the
   *  attempts alone. Returns false when the failure counts as one. */
  private async waitWithoutAttempt(op: PendingOperation, e: unknown): Promise<boolean> {
    if (isSendInFlight(e)) {
      if ((op.softWaitMs ?? 0) - (op.keyWaitMs ?? 0) >= SOFT_WAIT_BUDGET_MS) return false;
      await this.deferAttempt(op, SEND_IN_FLIGHT_RETRY_MS, "earlier attempt still running");
      return true;
    }
    if (!isKeysNotReady(e)) return false;
    this.roomsWaitingForKeys.add(op.roomId);
    // A lookup that hung for a minute is not worth waiting for a second time.
    const state = isPreparationTimeout(e) ? "not answered" : await this.reloadKeys(op.roomId);
    // Loaded and still not usable: somebody in the chat has no keys at all.
    if (state === "loaded") return false;
    await this.deferAttempt(op, keysRetryDelay(op.keyWaitMs ?? 0), `keys ${state}`, true);
    return true;
  }

  /** How far the keys of a room are, asking for them again if nobody does. */
  private async reloadKeys(roomId: string): Promise<string> {
    const roomCrypto = await withTimeout(this.getRoomCrypto(roomId), ROOM_PREPARATION_TIMEOUT_MS, "Room lookup")
      .catch(() => undefined);
    const state = roomCrypto?.getKeysLoadState?.() ?? "idle";
    if (state === "idle" || state === "failed") void roomCrypto?.prepare?.(state === "failed").catch(() => {});
    return state;
  }

  private async deferAttempt(op: PendingOperation, delay: number, reason: string, isKeyWait = false): Promise<void> {
    const now = Date.now();
    const waited = Math.max(0, now - (op.lastAttemptAt ?? now)) + delay;
    await this.db.pendingOps.update(op.id!, {
      status: "pending", nextAttemptAt: now + delay,
      softWaitMs: (op.softWaitMs ?? 0) + waited,
      ...(isKeyWait ? { keyWaitMs: (op.keyWaitMs ?? 0) + waited } : {}),
    });
    this.logWait(op, reason, delay);
  }

  /** Ids, types and times only: users pass their logs on. */
  private trace(op: PendingOperation, step: string, startedAt: number): void {
    console.info(
      `[SyncEngine] ${op.type} ${step}: op=${op.id} room=${op.roomId} retries=${op.retries}`
      + ` queued=${startedAt - op.createdAt}ms took=${Date.now() - startedAt}ms`,
    );
  }

  /** Say what holds a chat and how many messages wait behind it: once per cause,
   *  then once a minute. */
  private logWait(op: PendingOperation, reason: string, retryInMs: number): void {
    const what = `${op.id} ${reason}`;
    const now = Date.now();
    const last = this.loggedWaits.get(op.roomId);
    if (last?.what === what && now - last.at < WAIT_LOG_INTERVAL_MS) return;
    this.loggedWaits.set(op.roomId, { what, at: now });
    void this.db.pendingOps.where("[roomId+createdAt]")
      .between([op.roomId, 0], [op.roomId, Number.MAX_SAFE_INTEGER], true, true)
      .filter(other => other.status === "pending" && other.id! > op.id!).count()
      .then(behind => console.info(
        `[SyncEngine] room waits (${reason}): room=${op.roomId} op=${op.id} ${op.type}`
        + ` queued=${now - op.createdAt}ms next=${Math.round(retryInMs)}ms behind=${behind}`,
      ))
      .catch(() => undefined); // the DB is closing
  }

  /** The live echo may have supplied only the event ID. Finish local
   *  bookkeeping before retiring the op, including the durable media URL. */
  private async finishConfirmedSend(op: PendingOperation): Promise<boolean> {
    if (!SEND_OPS.has(op.type) || !op.clientId) return false;
    const msg = await this.messageRepo.getByClientId(op.clientId);
    if (!msg || (msg.roomId && msg.roomId !== op.roomId)) return false;
    if (!msg.eventId) return msg.status === "synced";
    if (msg.status === "synced" && !msg.localBlobUrl) return true;
    await this.messageRepo.finishOwnEcho(msg, msg.eventId);
    return true;
  }

  /**
   * Atomically claim the next claimable op (WEE-94). An op is claimable when
   * it is the HEAD of its room's queue (first pending op of the room in
   * creation order — FIFO within a room is a hard invariant), it is due
   * (nextAttemptAt <= now), and its room is busy in neither this engine
   * (`activeRooms`) nor any other tab (a "syncing" op of the same room).
   * Returns null if nothing is claimable.
   *
   * The whole select-and-mark runs in one rw-transaction on pendingOps, same
   * as before — concurrent engines (multi-tab) can't both claim the same
   * record, and a room claimed by another tab is excluded via its "syncing"
   * marker row, so two tabs can't run the same room out of order either.
   *
   * Iteration walks the "status" index, whose entries within one status value
   * are ordered by primary key (`++id` = creation order), and stops at the
   * first claimable head. The realistic outbound queue is tiny (tens of ops);
   * the previous O(log n) single-op lookup via [status+nextAttemptAt] cannot
   * express "head per room", so a short ordered walk replaces it.
   */
  private async claimDueOp(): Promise<PendingOperation | null> {
    return this.db.transaction("rw", this.db.pendingOps, async () => {
      const now = Date.now();

      // Rooms with an op currently in flight somewhere (this tab marks ops
      // "syncing" too, but activeRooms is checked as well to close the gap
      // between transaction commit and the worker registering the room).
      const busyRooms = new Set<string>(this.activeRooms);
      await this.db.pendingOps
        .where("status")
        .equals("syncing")
        .each((op) => {
          busyRooms.add(op.roomId);
        });

      // Walk pending ops in creation order; the first op seen for a room is
      // that room's head. Only a due head of a free room may be claimed.
      const seenRooms = new Set<string>();
      let claimed: PendingOperation | null = null;
      await this.db.pendingOps
        .where("status")
        .equals("pending")
        .until(() => claimed !== null)
        .each((op) => {
          if (claimed || seenRooms.has(op.roomId)) return;
          seenRooms.add(op.roomId);
          if (busyRooms.has(op.roomId)) return;
          const wait = (op.nextAttemptAt ?? 0) - now;
          if (wait > 0 && wait <= MAX_WAIT_MS) return; // head not due → room waits
          claimed = op;
        });

      if (!claimed) return null;
      const head = claimed as PendingOperation;
      // lastAttemptAt doubles as the claim lease timestamp — the watchdog
      // releases "syncing" rows whose lease expired (SYNCING_LEASE_MS).
      const claimedAt = Date.now();
      await this.db.pendingOps.update(head.id!, {
        status: "syncing",
        lastAttemptAt: claimedAt,
        attempted: mayHaveArrived(head),
      });
      return { ...head, status: "syncing", lastAttemptAt: claimedAt };
    });
  }

  /**
   * Look at pending ops scheduled for the future and return the smallest
   * remaining wait (in ms). Used to set a wake-up timer when the queue has
   * no immediately-due work but will have work later. O(log n) via the
   * [status+nextAttemptAt] compound index — only reads the first future op.
   *
   * `since` is when the claim pass started. Searching above the current
   * time instead lost an op that turned due between the claim pass and this
   * lookup: neither saw it as claimable, no timer was set and the retry
   * waited for the 30 s watchdog. Such an op gets a 0 ms wake; an op that
   * was already due at `since` (busy room, not the head) is not matched, so
   * this cannot spin.
   */
  private async findNextRetryDelay(since: number): Promise<number | null> {
    // An unbounded .above() also finds ["syncing", 0]. A long upload
    // would then schedule a zero-delay DB scan on every tick until done.
    const soonest = await this.db.pendingOps
      .where("[status+nextAttemptAt]")
      .between(["pending", since], ["pending", Number.MAX_SAFE_INTEGER], false, true)
      .first();
    if (!soonest) return null;
    return Math.min(MAX_WAIT_MS, Math.max(0, (soonest.nextAttemptAt ?? 0) - Date.now()));
  }

  /** Schedule a future tick to pick up retry-scheduled ops. */
  private scheduleWake(delayMs: number): void {
    this.kickScheduler(delayMs);
  }

  // ---------------------------------------------------------------------------
  // Operation dispatch
  // ---------------------------------------------------------------------------

  private async executeOperation(op: PendingOperation): Promise<void> {
    switch (op.type) {
      case "send_message":
        return this.syncSendMessage(op);
      case "send_file":
        return this.syncSendFile(op);
      case "edit_message":
        return this.syncEditMessage(op);
      case "delete_message":
        return this.syncDeleteMessage(op);
      case "send_reaction":
        return this.syncSendReaction(op);
      case "remove_reaction":
        return this.syncRemoveReaction(op);
      case "send_poll":
        return this.syncSendPoll(op);
      case "vote_poll":
        return this.syncVotePoll(op);
      case "send_transfer":
        return this.syncSendTransfer(op);
      default:
        console.warn("[SyncEngine] Unknown operation type:", op.type);
    }
  }

  // ---------------------------------------------------------------------------
  // Operation implementations
  // ---------------------------------------------------------------------------

  /** Bound the entire read-only preparation, including a stalled SDK
   *  clearLoadedMembersIfNeeded. A late completion cannot start a send. */
  private async prepareRoom(roomId: string): Promise<PcryptoRoomInstance | undefined> {
    // Stays set when this fails: the room then still waits for its keys.
    this.roomsWaitingForKeys.add(roomId);
    const startedAt = Date.now();
    const prepared = await withTimeout(this.getRoomCrypto(roomId).then(async room => {
      await room?.ensureMembers?.();
      return room;
    }), ROOM_PREPARATION_TIMEOUT_MS, ROOM_PREPARATION);
    this.roomsWaitingForKeys.delete(roomId);
    const took = Date.now() - startedAt;
    if (took >= SLOW_PREPARATION_MS) console.info(`[SyncEngine] keys ready: room=${roomId} took=${took}ms`);
    return prepared;
  }

  /** The last step before an event leaves the device. Fetching keys or uploading
   *  can take minutes, and until here the user may take the message back or
   *  change its text. From here on the server may have it, whatever the answer
   *  says. Returns the payload as it is now. */
  private async handOver(op: PendingOperation): Promise<PendingOperation["payload"]> {
    if (hasExpired(op)) throw new Error("Its time was over before it was sent");
    let payload: PendingOperation["payload"] | undefined;
    await this.db.pendingOps.where("id").equals(op.id!).modify((row) => {
      row.attempted = true;
      payload = row.payload;
    });
    if (!payload) throw new Error("Taken back before it was sent");
    return payload;
  }

  /** The user may have replied to a bubble, or edited it, that had no server ID
   *  yet. Ops of a room run in order, so that message is through by now. */
  private async serverEventId(id: string): Promise<string | undefined> {
    return id.startsWith("$") ? id : (await this.messageRepo.getByClientId(id))?.eventId ?? undefined;
  }

  /** The event a text replies to. Its message was not sent: then a plain text. */
  private async replyTarget(op: PendingOperation): Promise<string | undefined> {
    const id = op.payload.replyToEventId as string | undefined;
    const eventId = id && await this.serverEventId(id);
    if (!eventId || eventId === id) return eventId;
    // The quote in the own bubble leads to the message by the same ID.
    await this.db.messages.where("clientId").equals(op.clientId)
      .modify(msg => { if (msg.replyTo?.id === id) msg.replyTo.id = eventId; });
    return eventId;
  }

  private async syncSendMessage(op: PendingOperation): Promise<void> {
    const roomCrypto = await this.prepareRoom(op.roomId);
    const canEncrypt = !!roomCrypto?.canBeEncrypt();
    // Defense in depth: refuse to leak plaintext into a private room.
    // UI already blocks the compose via peerKeysOk, but a stale op in
    // the queue (e.g. background retry after peer lost keys) must not
    // silently downgrade. Public / "open channel" rooms fall through.
    if (!canEncrypt && (op.payload.encryptedOnly || roomCrypto?.requiresEncryption())) {
      throw new Error(`${ENCRYPTION_REQUIRED_NO_KEYS} — syncSendMessage`);
    }
    const replyToEventId = await this.replyTarget(op);
    const payload = await this.handOver(op) as {
      content: string;
      forwardedFrom?: { senderId: string; senderName?: string };
      noPreview?: boolean;
    };

    // Bounded: a silently dead crypto worker must surface as a retryable
    // failure, not an eternal "sending" spinner (see MESSAGE_ENCRYPT_TIMEOUT_MS).
    const content: Record<string, unknown> = canEncrypt
      ? { ...await withTimeout(roomCrypto!.encryptEvent(payload.content), MESSAGE_ENCRYPT_TIMEOUT_MS, "Message encrypt") }
      : { msgtype: "m.text", body: payload.content };
    if (replyToEventId) content["m.relates_to"] = { "m.in_reply_to": { event_id: replyToEventId } };
    if (payload.forwardedFrom) {
      content["forwarded_from"] = {
        sender_id: payload.forwardedFrom.senderId,
        sender_name: payload.forwardedFrom.senderName,
      };
    }
    // Signal that sender explicitly dismissed the preview
    if (payload.noPreview) content.no_preview = true;

    const serverEventId = await withTimeout(
      getMatrixClientService().sendEncryptedText(op.roomId, content, op.clientId),
      SEND_EVENT_TIMEOUT_MS,
      "Send event",
    );

    // Update local message: pending → synced
    await this.messageRepo.confirmSent(op.clientId, serverEventId, op.roomId);
  }

  private async syncSendFile(op: PendingOperation): Promise<void> {
    let payload = op.payload as {
      fileName: string;
      mimeType: string;
      msgtype: string;
      attachmentId: number;
      /** Optional human-readable body. When omitted, syncSendFile writes
       *  the legacy JSON-encoded `{name,type,size}` body used by m.file
       *  messages. m.image / m.audio senders override this with the
       *  caption or a short tag string ("Image" / "Audio"). */
      body?: string;
      /** Optional pre-computed info object (image dimensions, audio duration,
       *  etc.). Merged into `content.info` with secrets appended. Keeps the
       *  per-type metadata intact without forcing syncSendFile to re-inspect
       *  the blob. */
      eventInfo?: Record<string, unknown>;
      /** Optional top-level event fields merged after msgtype — e.g.
       *  caption / captionAbove / bastyon-specific flags. */
      eventExtras?: Record<string, unknown>;
      /** Forward attribution for the receiving side. When present the
       *  outbound Matrix event gets a `forwarded_from` field so recipients
       *  render «Forwarded from <name>» on top of the media bubble. Mirrors
       *  syncSendMessage. */
      forwardedFrom?: { senderId: string; senderName?: string };
    };
    const matrixService = getMatrixClientService();

    // Register before the first await so Cancel also covers the attachment read.
    const controller = new AbortController();
    this.activeUploads.set(op.clientId, controller);

    try {
      let attachment = await this.db.attachments.get(payload.attachmentId);
      if (controller.signal.aborted) return;
      if (!attachment) throw new Error(MISSING_ATTACHMENT_ERROR);
      // Reuse a completed upload if only the event PUT failed.
      const previousUpload = reusableUpload(attachment);
      if (!previousUpload && !attachment.localBlob) throw new Error(MISSING_ATTACHMENT_ERROR);

      const voice = previousUpload ? null : await convertOutgoingVoice(this.db, op, attachment, controller.signal);
      if (controller.signal.aborted) return;
      if (voice) {
        attachment = voice.attachment;
        payload = voice.payload as typeof payload;
      }

      const { url, secrets } = previousUpload
        ?? (await this.encryptAndUpload(op, attachment, attachment.localBlob!, controller));

      // --- Phase 3: send event (short, just a Matrix PUT) --------------------
      if (controller.signal.aborted) return;

      // Prefer structured fileInfo body (matches sendFile's JSON shape) so
      // existing viewers keep rendering. Callers that need richer metadata
      // (m.image with dimensions, m.audio with duration) pass eventInfo /
      // eventExtras which merge on top.
      // m.file with no explicit body: embed url + secrets inside the JSON
      // body so any client (old bastyon-chat parsers, recipients running
      // matrix-client.ts that JSON.parses body into pbody) can recover the
      // mxc URL even when they ignore top-level content.url. Without this
      // forwarded/uploaded PDFs throw MissingUrlError on the sender after
      // /sync re-parses the event (WEE-28).
      const defaultFileBody: Record<string, unknown> = {
        name: payload.fileName,
        type: payload.mimeType,
        size: attachment.size,
      };
      if (payload.msgtype === "m.file") {
        defaultFileBody.url = url;
        if (secrets) defaultFileBody.secrets = secrets;
      }
      const content: Record<string, unknown> = {
        msgtype: payload.msgtype,
        body: payload.body ?? JSON.stringify(defaultFileBody),
        url,
        ...(payload.eventExtras ?? {}),
      };
      if (payload.eventInfo) {
        content.info = {
          ...payload.eventInfo,
          ...(secrets ? { secrets } : {}),
        };
      } else if (secrets) {
        content.secrets = secrets;
      }
      if (payload.forwardedFrom) {
        content.forwarded_from = {
          sender_id: payload.forwardedFrom.senderId,
          sender_name: payload.forwardedFrom.senderName,
        };
      }

      await this.handOver(op);
      const serverEventId = await withTimeout(
        matrixService.sendEncryptedText(op.roomId, content, op.clientId),
        SEND_EVENT_TIMEOUT_MS,
        "Media send event",
      );

      // Persist the mxc URL on the local message. Without this the bubble
      // keeps a blob: URL that becomes invalid the moment the document is
      // unloaded — closing the chat or reloading the app paints a broken
      // image (issues #655, #629, #636). confirmMediaSent also clears
      // localBlobUrl and updates the room preview status atomically.
      const existing = await this.messageRepo.getByClientId(op.clientId);
      const baseFileInfo: LocalMessage["fileInfo"] = existing?.fileInfo ?? {
        name: payload.fileName,
        type: payload.mimeType,
        size: attachment.size,
        url,
      };
      const serverFileInfo: LocalMessage["fileInfo"] = {
        ...baseFileInfo,
        url,
        ...(secrets
          ? { secrets: secrets as { block: number; keys: string; v: number } }
          : {}),
      };
      await this.messageRepo.confirmMediaSent(
        op.clientId,
        serverEventId,
        serverFileInfo,
        op.roomId,
      );

      // Release the optimistic blob URL after a short grace window so any
      // in-flight render with that source can complete before the browser
      // invalidates it. Without this revoke the blob lingers in memory for
      // the lifetime of the document and slowly leaks as users send more
      // photos in the same session.
      const optimisticBlob = existing?.localBlobUrl;
      if (
        optimisticBlob &&
        typeof URL !== "undefined" &&
        typeof URL.revokeObjectURL === "function"
      ) {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(optimisticBlob);
          } catch {
            // Some test envs (e.g. happy-dom without object URLs) throw —
            // best-effort cleanup, ignore.
          }
        }, 5_000);
      }
    } catch (e) {
      // Only cancelMediaUpload aborts THIS controller. An XHR/SDK AbortError
      // without it is a transport failure. Silently swallowing that error in
      // processClaimedOp left the op "syncing" and blocked the room for 6 min.
      if (!controller.signal.aborted) throw e;
    } finally {
      // Release the controller slot regardless of outcome so a retry can
      // register a fresh one.
      const current = this.activeUploads.get(op.clientId);
      if (current === controller) this.activeUploads.delete(op.clientId);
    }
  }

  /** Phases 1-2 of syncSendFile: encrypt the blob for the room (if it is
   *  encrypted) and upload it. Records the result on the attachment so a
   *  retry after a failed send-event step can reuse it (reusableUpload). */
  private async encryptAndUpload(
    op: PendingOperation,
    attachment: LocalAttachment,
    blob: Blob,
    controller: AbortController,
  ): Promise<{ url: string; secrets: Record<string, unknown> | undefined }> {
    const matrixService = getMatrixClientService();
    // --- Phase 1: encrypt (fast, fails loudly) ----------------------------
    const roomCrypto = await this.prepareRoom(op.roomId);
    let fileToUpload: Blob = blob;
    let secrets: Record<string, unknown> | undefined;

    if (roomCrypto?.canBeEncrypt()) {
      const encrypted = await withTimeout(
        roomCrypto.encryptFile(blob),
        MEDIA_ENCRYPT_TIMEOUT_MS,
        "Media encrypt",
      );
      fileToUpload = encrypted.file;
      secrets = encrypted.secrets;
    } else if (roomCrypto?.requiresEncryption()) {
      // Defense in depth: refuse to upload a plaintext attachment into a
      // private room. Same rationale as syncSendMessage.
      throw new Error(`${ENCRYPTION_REQUIRED_NO_KEYS} — syncSendFile upload`);
    }

    await this.db.attachments.update(attachment.id!, {
      status: "uploading",
      encryptionSecrets: secrets,
    });

    // --- Phase 2: upload (longest — big files on slow links) --------------
    if (controller.signal.aborted) {
      throw new DOMException("Upload cancelled", "AbortError");
    }
    const onProgress = makeThrottledProgress((percent) => {
      // fire-and-forget; progress is advisory and must not stall upload
      void this.messageRepo.updateUploadProgress(op.clientId, percent);
    });
    // The retry loop sits *inside* the deadline so it covers the whole
    // upload phase (including in-attempt retries) rather than being reset
    // between attempts. The deadline scales with the file size and aborts the
    // request when it passes, so a retry never uploads beside a stale copy.
    // While it runs, the claim lease is renewed: a large file may upload for
    // longer than SYNCING_LEASE_MS.
    const renewLease = setInterval(() => {
      void this.db.pendingOps.update(op.id!, { lastAttemptAt: Date.now() }).catch(() => undefined);
    }, LEASE_RENEW_INTERVAL_MS);
    let url: string;
    try {
      url = await runWithDeadline(
        (signal, progress) =>
          uploadWithRetry(
            () => {
              progress(0, true);
              return matrixService.uploadContent(fileToUpload, (event) => {
                if (signal.aborted) return;
                progress(event.loaded);
                onProgress(event);
              }, signal);
            },
            signal,
          ),
        controller.signal,
        mediaUploadTimeoutMs(fileToUpload.size),
        "Media upload",
        (loaded) => uploadIdleMs(fileToUpload.size, loaded),
      );
    } finally {
      clearInterval(renewLease);
    }

    await this.db.attachments.update(attachment.id!, {
      status: "uploaded",
      remoteUrl: url,
    });
    return { url, secrets };
  }

  private async syncEditMessage(op: PendingOperation): Promise<void> {
    const payload = op.payload as { eventId: string; newContent: string };
    // Older builds queued edits of messages that never reached the server.
    const eventId = await this.serverEventId(payload.eventId);
    if (!eventId) return;
    const matrixService = getMatrixClientService();
    const roomCrypto = await this.prepareRoom(op.roomId);

    let content: Record<string, unknown>;
    if (roomCrypto?.canBeEncrypt()) {
      const encrypted = (await withTimeout(
        roomCrypto.encryptEvent(payload.newContent),
        MESSAGE_ENCRYPT_TIMEOUT_MS,
        "Message encrypt",
      )) as Record<string, unknown>;
      content = buildEditContent(eventId, payload.newContent, encrypted);
    } else {
      // Defense in depth: a plaintext edit would replace a ciphertext
      // bubble with the original text (server-visible), leaking the
      // message even if the original send was encrypted.
      if (roomCrypto?.requiresEncryption()) {
        throw new Error(`${ENCRYPTION_REQUIRED_NO_KEYS} — syncEditMessage`);
      }
      content = buildEditContent(eventId, payload.newContent, null);
    }

    // Idempotent edit: use clientId as txnId so an edit is never applied twice
    // if the user has multiple tabs or a flaky connection causes a retry.
    await withTimeout(
      matrixService.sendEncryptedText(op.roomId, content, op.clientId),
      SEND_EVENT_TIMEOUT_MS,
      "Send event",
    );
  }

  private async syncDeleteMessage(op: PendingOperation): Promise<void> {
    const payload = op.payload as { eventId: string };
    const matrixService = getMatrixClientService();
    await matrixService.redactEvent(op.roomId, payload.eventId);
  }

  private async syncSendReaction(op: PendingOperation): Promise<void> {
    const payload = op.payload as { eventId: string; emoji: string };
    const matrixService = getMatrixClientService();
    const reactionEventId = await matrixService.sendReaction(
      op.roomId,
      payload.eventId,
      payload.emoji,
    );

    // Store the reaction eventId so we can remove it later
    const msg = await this.messageRepo.getByEventId(payload.eventId);
    if (msg?.reactions?.[payload.emoji]) {
      msg.reactions[payload.emoji].myEventId = reactionEventId;
      await this.messageRepo.updateReactions(payload.eventId, msg.reactions);
    }
  }

  private async syncRemoveReaction(op: PendingOperation): Promise<void> {
    const payload = op.payload as { eventId: string; reactionEventId: string };
    const matrixService = getMatrixClientService();
    await matrixService.redactEvent(op.roomId, payload.reactionEventId);
  }

  private async syncSendPoll(op: PendingOperation): Promise<void> {
    const payload = op.payload as { question: string; options: string[] };
    const matrixService = getMatrixClientService();

    const answers = payload.options.map((text, i) => ({
      id: `option_${i}`,
      "org.matrix.msc1767.text": text,
      body: text,
    }));

    await this.handOver(op);
    await matrixService.sendPollStart(op.roomId, {
      "org.matrix.msc3381.poll.start": {
        kind: "org.matrix.msc3381.poll.disclosed",
        question: { body: payload.question, "org.matrix.msc1767.text": payload.question },
        answers,
        max_selections: 1,
      },
    });

    const pollEventId = `poll_${Date.now()}`;
    await this.messageRepo.confirmSent(op.clientId, pollEventId, op.roomId);
  }

  private async syncVotePoll(op: PendingOperation): Promise<void> {
    const payload = op.payload as { pollEventId: string; optionId: string };
    const matrixService = getMatrixClientService();

    await matrixService.sendPollResponse(op.roomId, {
      "m.relates_to": {
        rel_type: "m.reference",
        event_id: payload.pollEventId,
      },
      "org.matrix.msc3381.poll.response": {
        answers: [payload.optionId],
      },
    });
  }

  private async syncSendTransfer(op: PendingOperation): Promise<void> {
    const payload = op.payload as {
      txId: string;
      amount: number;
      from: string;
      to: string;
      message?: string;
    };
    const matrixService = getMatrixClientService();
    const roomCrypto = await this.prepareRoom(op.roomId);

    // New sends go out as plain text (use-messages → send_message); this op
    // only drains transfers queued by an older build. Send them the same way:
    // the Bastyon stx link, verified from the chain by every receiver.
    const transferBody = buildTransferMessageBody(payload.txId, payload.message);

    // Transfers MUST dedupe on retry — a double-send here would mean a
    // duplicate tip bubble for the recipient. Pass clientId as the Matrix
    // txnId on both the encrypted and plaintext paths.
    let serverEventId: string;
    if (roomCrypto?.canBeEncrypt()) {
      const encrypted = await withTimeout(
        roomCrypto.encryptEvent(transferBody),
        MESSAGE_ENCRYPT_TIMEOUT_MS,
        "Message encrypt",
      );
      await this.handOver(op);
      serverEventId = await withTimeout(
        matrixService.sendEncryptedText(op.roomId, encrypted, op.clientId),
        SEND_EVENT_TIMEOUT_MS,
        "Send event",
      );
    } else {
      // Defense in depth: transfer bodies carry a txId + recipient address
      // and must never land in the clear inside a private room.
      if (roomCrypto?.requiresEncryption()) {
        throw new Error(`${ENCRYPTION_REQUIRED_NO_KEYS} — syncSendTransfer`);
      }
      await this.handOver(op);
      serverEventId = await withTimeout(
        matrixService.sendText(op.roomId, transferBody, op.clientId),
        SEND_EVENT_TIMEOUT_MS,
        "Send event",
      );
    }

    await this.messageRepo.confirmSent(op.clientId, serverEventId, op.roomId);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  /** Mark the message associated with a failed operation.
   *  No-op when the message has already been confirmed (eventId present or
   *  status already "synced") — the matrix-js-sdk error happened after the
   *  server actually accepted the event and the /sync echo restored state.
   *  Without this guard the watchdog/retry-exhaustion path would flip a
   *  successfully delivered message back to "failed" and surface a false
   *  retry indicator (WEE-40). */
  private async markMessageFailed(op: PendingOperation, sendError?: string): Promise<void> {
    if (!op.clientId) return;
    if (await this.isMessageAlreadyConfirmed(op.clientId)) return;
    await this.messageRepo.updateStatus(
      { clientId: op.clientId },
      "failed",
      sendError,
    );

    // WEE-64: mirror the success-path room write (:607-610) so the chat-list
    // preview shows the same failed badge the open chat does. Guarded twice:
    //   (a) only outbound send-ops — an edit/reaction/delete failure must not
    //       corrupt the preview badge of an unrelated last message;
    //   (b) only when this message is still the room's last message
    //       (RoomRepository.syncLastMessageLocalStatus enforces the timestamp
    //       check) — a newer message already advanced the preview.
    if (SEND_OPS.has(op.type)) {
      const failedMsg = await this.messageRepo.getByClientId(op.clientId);
      if (failedMsg?.status === "failed" && !failedMsg.eventId) {
        await this.roomRepo.syncLastMessageLocalStatus(
          op.roomId,
          failedMsg.timestamp,
          "failed",
        );
      }
    }
  }

  /** Returns true when the local message row for `clientId` already has a
   *  server eventId or has been flipped to "synced" — typically by an
   *  upsertFromServer echo that won the race against the queue's failure
   *  handler. Used to suppress false-failed transitions in markMessageFailed
   *  and processTick. */
  private async isMessageAlreadyConfirmed(clientId: string): Promise<boolean> {
    const msg = await this.messageRepo.getByClientId(clientId);
    if (!msg) return false;
    return Boolean(msg.eventId) || msg.status === "synced";
  }

  /** Whether the Matrix client is ready to transport ops. Gates ONLY on an
   *  explicit `isReady() === false`; anything else (true, or a test double that
   *  omits `isReady` / returns undefined) is treated as ready, so the gate is a
   *  no-op under harnesses that don't model readiness. The real service always
   *  returns a boolean, so prod behaviour is exactly `isReady() === true`. */
  private isMatrixReady(): boolean {
    const svc = getMatrixClientService() as { isReady?: () => boolean };
    return svc.isReady?.() !== false;
  }

  /** Enqueue a new operation. Returns the operation ID. */
  async enqueue(
    type: PendingOperation["type"],
    roomId: string,
    payload: Record<string, unknown>,
    clientId?: string,
    maxRetries = 5,
  ): Promise<number> {
    // The newest edit wins: an older one still waiting (or failed) must not be
    // sent after it and bring the old text back.
    if (type === "edit_message") {
      await this.db.pendingOps.where("status").anyOf(["pending", "failed"])
        .filter(op => op.type === "edit_message" && op.roomId === roomId && op.payload.eventId === payload.eventId)
        .delete();
    }
    const id = await this.db.pendingOps.add({
      type,
      roomId,
      payload,
      status: "pending",
      retries: 0,
      maxRetries,
      createdAt: Date.now(),
      clientId: clientId ?? crypto.randomUUID(),
      nextAttemptAt: 0, // due immediately
      attempted: false,
    });

    // Kick off processing (non-blocking)
    this.processQueue();
    return id as number;
  }

  /** Re-arm the original op (including its txnId and persisted attachment).
   *  A double tap or a concurrent reconnect must never reset a live claim. */
  async retryOperation(opId: number): Promise<void> {
    await this.resetFailedOps("Retry", opId);
    this.processQueue();
  }

  /** One Retry per local row, including a double tap racing a reconnect.
   *  Only an optimistic insert whose enqueue failed needs a new op.
   *  For a PKOIN transfer this repeats the chat message about it, never the
   *  payment: the queue holds nothing but the ID of a transaction already sent. */
  async retryTextMessage(roomId: string, clientId: string): Promise<void> {
    await this.db.transaction("rw", [this.db.pendingOps, this.db.messages, this.db.rooms, this.db.attachments], async () => {
      const msg = await this.messageRepo.getByClientId(clientId);
      if (!msg?.localId || msg.roomId !== roomId || msg.status !== "failed" || msg.eventId) return;
      const ops = await this.db.pendingOps.where("clientId").equals(clientId)
        .filter(op => op.roomId === roomId && SEND_OPS.has(op.type)).toArray();
      if (ops.some(op => op.status !== "failed")) return;
      if (ops.length) {
        await this.resetFailedOps("Retry", ops[0].id);
        return;
      }
      await this.db.messages.update(msg.localId, { status: "pending", sendError: undefined });
      await this.roomRepo.syncLastMessageLocalStatus(roomId, msg.timestamp, "pending");
      await this.enqueue("send_message", roomId, {
        content: msg.transferInfo
          ? buildTransferMessageBody(msg.transferInfo.txId, msg.transferInfo.message)
          : msg.callLinkInfo ? buildCallLinkBody(msg.callLinkInfo) : msg.content,
        ...(msg.replyTo ? { replyToEventId: msg.replyTo.id } : {}),
        ...(msg.forwardedFrom ? { forwardedFrom: msg.forwardedFrom } : {}),
      }, clientId);
    });
    this.processQueue();
  }

  /** The connection is back: re-arm what failed, and try what still waits now,
   *  with attempts left. Safe to call at any time and more than once: an op in
   *  flight is not touched, and every copy of an op carries the same
   *  transaction ID. */
  async retryAllFailed(reason = "requested"): Promise<void> {
    await this.resetFailedOps(reason);
    await this.db.pendingOps.where("status").equals("pending")
      .filter(op => op.retries > 0 || !!op.nextAttemptAt)
      .modify(op => {
        op.attempted = mayHaveArrived(op); // the fields it falls back on are reset
        op.nextAttemptAt = 0;
        op.softWaitMs = op.keyWaitMs = 0;
        // Not for uploads, see isSpent in processClaimedOp.
        if (op.type !== "send_file") op.retries = 0;
      });
    this.processQueue();
  }

  /** Participant keys of a room arrived: send what waits for them now, and
   *  re-arm the recent sends that failed only because the keys were missing. */
  async retryKeyFailures(roomId: string): Promise<void> {
    const failed = await this.db.pendingOps.where("status").equals("failed")
      .filter(op => op.roomId === roomId && isKeysNotReady(op.errorMessage) && !needsUser(op)).primaryKeys();
    for (const id of failed) await this.resetFailedOps("keys arrived", id as number, false);
    const isWaiting = this.roomsWaitingForKeys.has(roomId);
    if (isWaiting) {
      await this.db.pendingOps.where("status").equals("pending")
        .filter(op => op.roomId === roomId && !!op.nextAttemptAt).modify({ nextAttemptAt: 0 });
    }
    if (isWaiting || failed.length > 0) this.processQueue();
  }

  /** The user typed a text again because the first copy never left. Sending
   *  both would deliver it twice as soon as the connection is back, so keep the
   *  waiting copy (its transaction ID may already have reached the server) and
   *  push it. Returns true when such a copy exists and nothing new must be sent. */
  async resumeWaitingText(roomId: string, content: string, replyToEventId?: string): Promise<boolean> {
    const now = Date.now();
    const candidates = await this.db.pendingOps.where("[roomId+createdAt]")
      .between([roomId, 0], [roomId, now - DUPLICATE_TEXT_MIN_AGE_MS], true, true)
      .filter(op => op.type === "send_message" && op.payload.content === content
        && op.payload.replyToEventId === replyToEventId && !op.payload.forwardedFrom
        && (op.status !== "failed" || now - (op.failedAt ?? op.createdAt) <= AUTO_RETRY_MAX_AGE_MS))
      .toArray();
    // After anything newer in the chat a short text ("yes") answers something
    // else. A long one, or a reply to the same message, is still the same.
    const mustBeLast = !replyToEventId && content.length <= SHORT_ANSWER_LENGTH;
    const last = mustBeLast && candidates.length > 0 ? await this.messageRepo.getLastNonDeleted(roomId) : undefined;
    for (const op of candidates) {
      if (mustBeLast && op.clientId !== last?.clientId) continue;
      const msg = await this.messageRepo.getByClientId(op.clientId);
      if (!msg || msg.softDeleted || msg.eventId || msg.status === "synced") continue;
      this.trace(op, `typed again, the waiting copy (${op.status}) stays`, now);
      if (op.status === "failed") await this.resetFailedOps("typed again", op.id);
      else await this.db.pendingOps.update(op.id!, { nextAttemptAt: 0 });
      this.processQueue();
      return true;
    }
    return false;
  }

  /** Put failed ops back into the queue: one (`opId`, normally the user's Retry)
   *  or all. What goes again without the user is limited, see needsUser. */
  private async resetFailedOps(reason: string, opId?: number, isByUser = opId !== undefined): Promise<void> {
    const rearmed: string[] = [];
    const kept: string[] = [];
    for (const op of await this.db.pendingOps.where("status").equals("failed").filter(hasExpired).toArray()) {
      await this.dropIfObsolete(op, Date.now());
    }
    await this.db.transaction("rw", [this.db.pendingOps, this.db.messages, this.db.rooms, this.db.attachments], async () => {
      const failed = await this.db.pendingOps.where("status").equals("failed")
        .filter(op => opId === undefined || op.id === opId).toArray();
      for (const op of failed) {
        const blocker = isByUser ? null : needsUser(op);

        if (op.clientId && SEND_OPS.has(op.type)) {
          // Older text retries inserted an additional op. Never resurrect
          // its failed predecessor beside a live claim on reconnect.
          if (op.type === "send_message" && await this.db.pendingOps.where("clientId").equals(op.clientId)
            .filter(other => other.roomId === op.roomId && other.type === op.type && other.status !== "failed").first()) {
            await this.db.pendingOps.delete(op.id!);
            continue;
          }
          const msg = await this.messageRepo.getByClientId(op.clientId);
          if (msg) {
            if (msg.eventId || msg.status === "synced" || msg.status === "cancelled") {
              if (msg.eventId && msg.status !== "cancelled" && (msg.status !== "synced" || msg.localBlobUrl)) {
                await this.messageRepo.finishOwnEcho(msg, msg.eventId);
              }
              await this.db.pendingOps.delete(op.id!);
              continue;
            }
            if (msg.softDeleted) {
              await this.db.pendingOps.delete(op.id!);
              continue;
            }
            if (!blocker) {
              // Keep the bubble, cancel control and room preview in step with
              // the queue. Otherwise the UI still offers Retry mid-upload.
              await this.db.messages.update(msg.localId!, {
                status: "pending", sendError: undefined,
                ...(op.type === "send_file" ? { uploadProgress: 0 } : {}),
              });
              await this.roomRepo.syncLastMessageLocalStatus(op.roomId, msg.timestamp, "pending");
            }
          }
        }
        if (op.type === "edit_message" && await this.isObsolete(op)) {
          await this.db.pendingOps.delete(op.id!);
          continue;
        }
        const label = `${op.id}:${op.type}`;
        if (blocker) {
          kept.push(`${label}(${blocker})`);
          continue;
        }
        await this.db.pendingOps.update(op.id!, {
          status: "pending", retries: 0, softWaitMs: 0, keyWaitMs: 0, attempted: mayHaveArrived(op),
          errorMessage: undefined, nextAttemptAt: 0,
          // Kept over automatic repeats: they end AUTO_RETRY_MAX_AGE_MS after the first failure.
          failedAt: isByUser ? undefined : op.failedAt,
        });
        rearmed.push(label);
      }
    });
    if (rearmed.length + kept.length > 0) {
      console.info(`[SyncEngine] re-armed (${reason}): ${shortList(rearmed)}; left to the user: ${shortList(kept)}`);
    }
  }

  /** Get count of pending/failed operations */
  async getQueueStatus(): Promise<{ pending: number; failed: number }> {
    const pending = await this.db.pendingOps.where("status").equals("pending").count();
    const failed = await this.db.pendingOps.where("status").equals("failed").count();
    return { pending, failed };
  }

  /**
   * Cancel an in-flight media upload by clientId. Aborts the signal so the
   * Matrix SDK tears down the XHR, then removes the pending op so the
   * scheduler does not resume it after restart. The caller (use-messages
   * cancelMediaUpload) owns flipping status to "cancelled" / revoking the
   * preview blob URL.
   */
  async cancelMediaUpload(clientId: string): Promise<void> {
    this.activeUploads.get(clientId)?.abort();
    this.activeUploads.delete(clientId);
    await this.db.transaction("rw", [this.db.messages, this.db.pendingOps], async () => {
      // Narrow the delete to send_file ops. clientId is not unique across
      // op types (a send_message op could share it), so a broad delete
      // could clobber unrelated queued sends.
      const ops = await this.db.pendingOps.where("clientId").equals(clientId)
        .filter((op) => op.type === "send_file").toArray();
      // The upload may be over and its event on the way, or there already.
      if (ops.some(mayHaveArrived)) {
        await this.db.messages.where("clientId").equals(clientId)
          .filter(msg => !msg.eventId && !msg.softDeleted).modify({ redactWhenConfirmed: true });
      }
      await this.db.pendingOps.bulkDelete(ops.map(op => op.id!));
    });
    this.kickScheduler(0);
  }

  /** Cancel a pending/failed operation and clean up */
  async cancelOperation(opId: number): Promise<void> {
    const op = await this.db.pendingOps.get(opId);
    if (!op) return;

    // Remove the pending message if it was a send
    if (op.type === "send_message" || op.type === "send_file" || op.type === "send_transfer") {
      const msg = await this.messageRepo.getByClientId(op.clientId);
      if (msg?.localId && !msg.eventId) {
        await this.db.messages.delete(msg.localId);
      }
    }

    await this.db.pendingOps.delete(opId);
    this.onChange?.(op.roomId);
  }
}
