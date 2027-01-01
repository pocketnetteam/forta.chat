// ---------------------------------------------------------------------------
// Local-first chat database — barrel export
// ---------------------------------------------------------------------------

export { ChatDatabase } from "./schema";
export { useLiveQuery } from "./use-live-query";
export type {
  LocalRoom,
  LocalMessage,
  LocalMessageStatus,
  LocalUser,
  PendingOperation,
  OperationType,
  SyncStateEntry,
  LocalAttachment,
  DecryptionJob,
  ListenedMessage,
  SearchCacheRow,
  LocalChannel,
  ChannelLastContent,
  MediaCacheIndexEntry,
  MediaCacheBlobRow,
  MediaCacheCategory,
  CallProvider,
  LocalAiChat,
  LocalAiMessage,
  AiMessageStatus,
} from "./schema";
export { CallProvidersRepository } from "./call-providers-repository";
export { AiChatRepository } from "./ai-chat-repository";
export { AiMessageRepository } from "./ai-message-repository";
export { DecryptionWorker } from "./decryption-worker";
export { ListenedRepository } from "./listened-repository";
export { SearchCacheRepository } from "./search-cache-repository";
export type { CachedSearchUser, SearchCacheEntry } from "./search-cache-repository";

export { localToMessage, localToMessages, localStatusToMessageStatus, deriveOutboundStatus } from "./mappers";
export { MessageRepository } from "./message-repository";
export {
  compareLocalMessagesTimelineAsc,
  localMessageTimelineId,
  sortLocalMessagesTimelineAsc,
} from "./timeline-sort";
export { RoomRepository, roomSyncChanges } from "./room-repository";
export type { RoomChange, RoomSyncUpdate } from "./room-repository";
export { ChannelRepository } from "./channel-repository";
export { UserRepository } from "./user-repository";
export { SyncEngine } from "./sync-engine";
export { describeSendError } from "./describe-send-error";
export {
  isAbortError,
  isFileTooLargeError,
  isNonRetryableUploadError,
  isUploadFatal,
  SERVER_FILE_TOO_LARGE_ERROR,
} from "./upload-error";
export { EventWriter } from "./event-writer";
export type {
  ParsedMessage,
  ParsedReaction,
  ParsedEdit,
  ParsedRedaction,
  ParsedReceipt,
} from "./event-writer";
export { WriteBuffer } from "./write-buffer";
export type { BufferedWrite, WriteBufferOptions } from "./write-buffer";

// ---------------------------------------------------------------------------
// Singleton management — one ChatDatabase instance per logged-in user
// ---------------------------------------------------------------------------

import { logCatch } from "@/shared/lib/log-catch";
import { ChatDatabase, type LocalRoom } from "./schema";
import { MessageRepository } from "./message-repository";
import { RoomRepository } from "./room-repository";
import { ChannelRepository } from "./channel-repository";
import { UserRepository } from "./user-repository";
import { CallProvidersRepository } from "./call-providers-repository";
import { AiChatRepository } from "./ai-chat-repository";
import { AiMessageRepository } from "./ai-message-repository";
import { SyncEngine } from "./sync-engine";
import { EventWriter } from "./event-writer";
import { DecryptionWorker } from "./decryption-worker";
import { ListenedRepository } from "./listened-repository";
import { SearchCacheRepository } from "./search-cache-repository";
import { repairChatList } from "./repair-chat-list";
import { whenChatsInteractive } from "@/shared/lib/boot-signals";
import type { PcryptoRoomInstance } from "@/entities/matrix/model/matrix-crypto";

export interface ChatDbKit {
  db: ChatDatabase;
  messages: MessageRepository;
  rooms: RoomRepository;
  channels: ChannelRepository;
  users: UserRepository;
  callProviders: CallProvidersRepository;
  /** AI-chat repositories — `local-ai` Mode B integration. Not part of the
   *  Matrix/SyncEngine pipeline, exposed here only because `ChatDatabase` is
   *  the shared per-user Dexie instance (see schema.ts §"Local AI chats"). */
  aiChats: AiChatRepository;
  aiMessages: AiMessageRepository;
  syncEngine: SyncEngine;
  eventWriter: EventWriter;
  decryptionWorker: DecryptionWorker;
  listened: ListenedRepository;
  searchCache: SearchCacheRepository;
  /** Debounced retry for a room — wire to key-arrival callbacks */
  retryRoomDecryption?: (roomId: string) => void;
  /** Entries of the chat list that an older build, or a kill, left behind the
   *  state of their messages. Takes the rooms the list has just read. */
  repairChatList?: (rooms: LocalRoom[]) => Promise<void>;
  /**
   * Run the deferred recovery table scans (stranded ops, stuck media,
   * stuck encrypted messages, cross-device heal, GC). Idempotent — fires
   * automatically once the chat list is interactive (WEE-97), exposed for
   * tests and manual triggering.
   */
  runDeferredRecovery?: () => void;
  /** Cleanup event listeners. Called on user switch / logout. */
  dispose?: () => void;
}

let currentKit: ChatDbKit | null = null;
let currentUserId: string | null = null;

/** WEE-97: max wait before deferred recovery scans run unconditionally. */
const DEFERRED_RECOVERY_FALLBACK_MS = 30_000;
/** WEE-97: settle delay after chats-interactive before recovery scans start. */
const DEFERRED_RECOVERY_SETTLE_MS = 1_000;

/**
 * Initialize (or re-initialize) the local-first chat database for a user.
 *
 * Call this after login, when `authStore.address` is available.
 * If the userId changes, the previous database is closed and a new one opened.
 *
 * @param userId  Bastyon hex address (used to namespace the DB: `bastyon-chat-{userId}`)
 * @param getRoomCrypto  Function to get Pcrypto room instance for encryption
 * @param onChange  Optional callback invoked when a room's data changes
 * @param preloadKeysFn  Optional: starts one batched key load for these
 *   addresses; the decryption worker calls it before each tick's decrypts
 */
export function initChatDb(
  userId: string,
  getRoomCrypto: (roomId: string) => Promise<PcryptoRoomInstance | undefined>,
  onChange?: (roomId: string) => void,
  fetchPreviewFn?: (url: string) => Promise<import("@/entities/chat/model/types").LinkPreview | null>,
  preloadKeysFn?: (addresses: string[]) => void,
  getMatrixUserId?: () => string | null,
  getSendRoomCrypto = getRoomCrypto,
): ChatDbKit {
  // If same user, return existing kit
  if (currentKit && currentUserId === userId) {
    return currentKit;
  }

  // Close previous DB if switching users
  if (currentKit) {
    currentKit.dispose?.();
    currentKit.db.close();
    currentKit = null;
    currentUserId = null;
  }

  const db = new ChatDatabase(userId);
  const messages = new MessageRepository(db, getMatrixUserId ? { address: userId, getMatrixId: getMatrixUserId } : undefined);
  const rooms = new RoomRepository(db);
  const channels = new ChannelRepository(db);
  const users = new UserRepository(db);
  const callProviders = new CallProvidersRepository(db);
  const aiMessages = new AiMessageRepository(db);
  const aiChats = new AiChatRepository(db, aiMessages);
  const listened = new ListenedRepository(db);
  const searchCache = new SearchCacheRepository(db);
  const syncEngine = new SyncEngine(db, messages, rooms, getSendRoomCrypto, onChange);
  const eventWriter = new EventWriter(db, messages, rooms, users, onChange, fetchPreviewFn);
  syncEngine.onExpired = (clientId) => eventWriter.deleteUnsentMessage(clientId, true);
  const decryptionWorker = new DecryptionWorker(db, async (roomId: string) => {
    const crypto = await getRoomCrypto(roomId);
    if (!crypto) return undefined;
    return {
      decryptEvent: (raw: unknown) => crypto.decryptEvent(raw as Record<string, unknown>),
      getKeysLoadState: () => crypto.getKeysLoadState?.() ?? "idle",
    };
  }, rooms, fetchRawEventFromServer, preloadKeysFn, userId);

  // --- Event-driven decryption retry triggers ---
  // Every start reports the keys of hundreds of rooms within seconds. They are
  // retried together: four transactions for each room held up the messages of
  // the chat being opened.
  const roomsToRetry = new Set<string>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryRoomDebounced = (roomId: string) => {
    roomsToRetry.add(roomId);
    retryTimer ??= setTimeout(() => {
      retryTimer = undefined;
      const roomIds = [...roomsToRetry];
      roomsToRetry.clear();
      // Recover ONLY a room's newest persisted "[encrypted]" message (queue
      // may have drifted/died, e.g. after the 502 key-outage) so the sidebar
      // preview refreshes on key arrival — the rest of the history decrypts
      // lazily as bubbles scroll into view. Also retry any live queue jobs.
      decryptionWorker.recoverLatestStuckMessages(roomIds).catch(logCatch("[local-db] Stuck message recovery on key arrival"));
      decryptionWorker.retryForRooms(roomIds).catch(logCatch("[local-db] Decryption retry on key arrival"));
    }, 500);
  };

  // Trigger: online transition — retry all waiting jobs
  const onOnline = () => decryptionWorker.retryAllWaiting();
  window.addEventListener("online", onOnline);

  // Cleanup function for user switch / logout
  let disposed = false;
  const disposeRetryTriggers = () => {
    disposed = true;
    window.removeEventListener("online", onOnline);
    clearTimeout(retryTimer);
    decryptionWorker.dispose();
    // Stop SyncEngine's 30s watchdog interval — without this, every user
    // switch / logout leaves the previous SyncEngine's watchdog ticking
    // forever against a closed Dexie handle (caught, but never stops).
    syncEngine.dispose();
  };

  // Snapshot genuinely stranded "syncing" ops BEFORE the queue starts —
  // indexed lookup, a few rows. The deferred recoverStrandedOps below resets
  // only these ids, so it can never clobber an op the live queue has since
  // claimed (SyncEngine ordering contract).
  const strandedOpIdsPromise = syncEngine.snapshotStrandedOpIds().catch(() => [] as number[]);

  // Start the outbound queue and pending decryption jobs immediately — both
  // are needed for live messaging. Heavy recovery table scans are deferred
  // below (WEE-97) so they don't compete with the first fullRoomRefresh.
  strandedOpIdsPromise.then(() => syncEngine.processQueue()).catch(logCatch("[local-db] Outbound queue start"));
  // WEE-93: first re-queue jobs stranded in "processing" by a session that
  // died mid-tick (cheap indexed modify — NOT a table scan, safe before the
  // deferred recovery block), then start the decryption worker.
  decryptionWorker.recoverOrphanedProcessing()
    .catch(logCatch("[local-db] Orphaned decryption job recovery"))
    .then(() => decryptionWorker.tick())
    .catch(logCatch("[local-db] Decryption worker start"));

  // WEE-97: recovery/GC sweeps are full-table scans that used to run on every
  // login BEFORE the chat list was interactive, competing with fullRoomRefresh
  // writes. Deferred until the chats-interactive signal (or its fallback
  // timeout — recovery is guaranteed to run even if boot never completes).
  let deferredRecoveryRan = false;
  const runDeferredRecovery = () => {
    if (deferredRecoveryRan || disposed) return;
    deferredRecoveryRan = true;

    // Recover operations stranded in "syncing" state after app crash, then
    // re-kick the queue. Scoped to the startup snapshot so ops claimed by
    // this session's already-running processQueue are never reset mid-flight.
    strandedOpIdsPromise
      .then((ids) => syncEngine.recoverStrandedOps(ids))
      .then(() => syncEngine.processQueue())
      .catch(logCatch("[local-db] Stranded op recovery"));

    // Recover orphaned sends left by earlier builds without atomic enqueue.
    messages.recoverStuckMedia().then((count) => {
      if (count > 0) console.info(`[local-db] Recovered ${count} orphaned send(s) → marked as failed`);
    }).catch((e) => {
      console.warn("[local-db] Outgoing message recovery failed:", e);
    });

    messages.cleanupCancelledUploads()
      .then((count) => {
        if (count > 0) console.info(`[local-db] Cleaned up ${count} cancelled upload(s)`);
      })
      .catch((e) => {
        console.warn("[local-db] Cancelled upload cleanup failed:", e);
      });

    // Re-enqueue the NEWEST message stranded as "[encrypted]" in each room from
    // a previous session (ciphertext still on the row, e.g. failed during the
    // 502 key-outage). Only the latest per room is recovered here so the sidebar
    // previews refresh without eagerly decrypting every room's full backlog on
    // boot — older messages decrypt on demand when scrolled into view.
    decryptionWorker.recoverLatestStuckMessages().then((count) => {
      if (count > 0) console.info(`[local-db] Re-queued ${count} latest stuck encrypted message(s) for decryption`);
    }).catch(logCatch("[local-db] Latest stuck message recovery"));

    // Post-migration: re-fetch and enqueue cross-device messages marked by v5 migration.
    // These have content="[encrypted]", decryptionStatus="pending", but no encryptedBody.
    // We need to fetch the raw event from the server to enable DecryptionWorker to process them.
    healCrossDeviceMessages(db, messages, decryptionWorker, getRoomCrypto).catch((e) => {
      console.warn("[local-db] Cross-device heal sweep failed:", e);
    });

    // Garbage-collect tombstoned rooms older than 30 days (non-blocking)
    rooms.garbageCollectTombstones().catch((e) => {
      console.warn("[local-db] Tombstone GC failed:", e);
    });

    // GC expired search-cache entries (non-blocking)
    searchCache.garbageCollect().catch((e) => {
      console.warn("[local-db] SearchCache GC failed:", e);
    });
  };

  // Auto-trigger: chats interactive, or 30s fallback (login stuck / boot error).
  // The extra 1s lets the first fullRoomRefresh write burst settle so the
  // recovery scans don't contend with it on the Dexie connection.
  whenChatsInteractive(DEFERRED_RECOVERY_FALLBACK_MS).then(() => {
    setTimeout(runDeferredRecovery, DEFERRED_RECOVERY_SETTLE_MS);
  });

  currentKit = { db, messages, rooms, channels, users, callProviders, aiChats, aiMessages, syncEngine, eventWriter, decryptionWorker, listened, searchCache, retryRoomDecryption: retryRoomDebounced, repairChatList: (stored) => repairChatList(db, stored, userId), runDeferredRecovery, dispose: disposeRetryTriggers };
  currentUserId = userId;

  return currentKit;
}

/**
 * Read a user's local contact aliases straight from Dexie, WITHOUT spinning up
 * the full ChatDbKit (no SyncEngine, no decryption worker, no recovery scans,
 * no network). Used to hydrate chat-store.localAliases at cold boot / offline
 * BEFORE Matrix init, so locally renamed contacts render their alias from the
 * first frame even with zero connectivity (WEE-102).
 *
 * Reuses the live kit's connection when one is already open for this user;
 * otherwise opens a short-lived connection and closes it after the read.
 */
export async function readUserAliases(
  userId: string,
): Promise<Record<string, { alias: string; updatedAt: number }>> {
  if (currentKit && currentUserId === userId) {
    return currentKit.users.getAllAliases();
  }
  const db = new ChatDatabase(userId);
  try {
    return await new UserRepository(db).getAllAliases();
  } finally {
    db.close();
  }
}

/**
 * Get the current ChatDbKit. Throws if not initialized.
 * Use this in composables/stores after login.
 */
export function getChatDb(): ChatDbKit {
  if (!currentKit) {
    throw new Error("[local-db] ChatDatabase not initialized. Call initChatDb() after login.");
  }
  return currentKit;
}

/**
 * Check if the local DB is initialized.
 */
export function isChatDbReady(): boolean {
  return currentKit !== null;
}

/** Address of the account whose DB is open now. It can differ from the signed-in
 *  one for a moment while the account changes. */
export function chatDbAccount(): string | null {
  return currentKit && currentUserId;
}

/**
 * Destroy the local DB instance (on logout).
 * Closes the Dexie connection but does NOT delete data.
 * Call `deleteChatDb()` to also wipe all local data.
 */
export function closeChatDb(): void {
  if (currentKit) {
    // dispose() also stops the decryption worker and cancels any deferred
    // recovery still waiting on the chats-interactive signal (WEE-97).
    currentKit.dispose?.();
    currentKit.db.close();
    currentKit = null;
    currentUserId = null;
  }
}

/**
 * Delete all local data for the current user (GDPR, "clear data" button).
 * Also closes the connection.
 */
export async function deleteChatDb(): Promise<void> {
  if (currentKit) {
    currentKit.dispose?.();
    await currentKit.db.delete();
    currentKit = null;
    currentUserId = null;
  }
}

// ---------------------------------------------------------------------------
// Post-migration self-healing for cross-device sync bug
// ---------------------------------------------------------------------------

const HEAL_BATCH_SIZE = 50;
const HEAL_CONCURRENCY = 5;

/**
 * After v5 migration marks broken messages as "[encrypted]" + "pending",
 * this function tries to re-decrypt them by fetching raw events from the server.
 * Runs once per session, non-blocking.
 */
async function healCrossDeviceMessages(
  db: ChatDatabase,
  messageRepo: MessageRepository,
  decryptionWorker: DecryptionWorker,
  getRoomCrypto: (roomId: string) => Promise<PcryptoRoomInstance | undefined>,
): Promise<void> {
  // Check if we already ran this heal in this session (use syncState as flag)
  const healKey = "cross_device_heal_v5";
  const healFlag = await db.syncState.get(healKey);
  if (healFlag) return;

  // Find messages that were marked by v5 migration:
  // content="[encrypted]", decryptionStatus="pending", no encryptedBody
  const brokenMessages = await db.messages
    .filter((m) =>
      m.content === "[encrypted]" &&
      m.decryptionStatus === "pending" &&
      !m.encryptedBody &&
      m.eventId !== null &&
      m.eventId.startsWith("$") &&
      !m.softDeleted
    )
    .limit(HEAL_BATCH_SIZE)
    .toArray();

  if (brokenMessages.length === 0) {
    await db.syncState.put({ key: healKey, value: Date.now() });
    return;
  }

  console.log(`[local-db] Healing ${brokenMessages.length} cross-device messages...`);

  let healed = 0;
  let enqueued = 0;

  // Process in small concurrent batches
  for (let i = 0; i < brokenMessages.length; i += HEAL_CONCURRENCY) {
    const batch = brokenMessages.slice(i, i + HEAL_CONCURRENCY);
    await Promise.allSettled(batch.map(async (msg) => {
      try {
        const roomCrypto = await getRoomCrypto(msg.roomId);
        if (!roomCrypto) {
          // Can't decrypt now — enqueue for DecryptionWorker retry later
          // We need raw event body, but don't have it. Skip for now.
          return;
        }

        // Try to fetch the raw event from Matrix server via the SDK
        // The roomCrypto object has access to the Matrix client
        // We'll try to decrypt using the event ID lookup
        const rawEvent = await fetchRawEventFromServer(msg.roomId, msg.eventId!);
        if (!rawEvent) return;

        try {
          const result = await roomCrypto.decryptEvent(rawEvent);
          // Success — update the message directly
          await db.messages.update(msg.localId!, {
            content: result.body,
            decryptionStatus: "ok",
            encryptedBody: undefined,
          });
          healed++;
        } catch {
          // Decryption failed — enqueue for retry with raw body
          await decryptionWorker.enqueue(
            msg.eventId!,
            msg.roomId,
            JSON.stringify(rawEvent),
          );
          // Also store encryptedBody on the message for future retries
          await db.messages.update(msg.localId!, {
            encryptedBody: JSON.stringify(rawEvent),
          });
          enqueued++;
        }
      } catch {
        // Non-critical — skip this message
      }
    }));
  }

  const unprocessed = brokenMessages.length - (healed + enqueued);
  console.log(`[local-db] Cross-device heal: ${healed} decrypted, ${enqueued} enqueued, ${unprocessed} skipped`);

  // Only mark as done if all messages were processed (or none needed processing).
  // If crypto/server was unavailable, leave the flag unset so we retry next session.
  if (unprocessed === 0) {
    await db.syncState.put({ key: healKey, value: Date.now() });
  }
}

/**
 * Fetch a raw event from the Matrix server by room ID and event ID.
 * Uses fetchEventContext to get timeline events, then finds the target.
 */
async function fetchRawEventFromServer(
  roomId: string,
  eventId: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const { getMatrixClientService } = await import("@/entities/matrix/model/matrix-client");
    const matrixService = getMatrixClientService();

    const events = await matrixService.fetchEventContext(roomId, eventId, 5);
    // Find the target event in the returned timeline
    for (const evt of events) {
      const raw = (evt as any)?.event ?? evt;
      if (raw?.event_id === eventId) {
        return raw as Record<string, unknown>;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
