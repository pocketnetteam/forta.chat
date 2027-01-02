import type { ChatDatabase, DecryptionJob, LocalMessage } from "./schema";
import type { RoomRepository } from "./room-repository";
import { MessageType } from "@/entities/chat/model/types";
import { PAIRING_LINE_CONTENT, pairingSystemMeta } from "@/shared/lib/bastywin-pair";
import { cryptoDebug } from "@/shared/lib/utils/crypto-debug";
import { eventKeyAddresses } from "@/shared/lib/matrix/pcrypto-recipients";

type RoomCrypto = {
  decryptEvent(raw: unknown): Promise<{ body: string }>;
  getKeysLoadState?(): string;
};
type GetRoomCrypto = (roomId: string) => Promise<RoomCrypto | undefined>;
type FetchRawEvent = (roomId: string, eventId: string) => Promise<Record<string, unknown> | undefined>;
/** Starts one batched load of these users' encryption keys (fire-and-forget). */
type PreloadKeys = (addresses: string[]) => void;

const FAST_BACKOFF_MS = [2_000, 5_000, 10_000];
const SLOW_BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000];
const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 20;

/** Pcrypto's "no AES key for the sender" error. Once the room's keys have
 *  loaded it means the message was never encrypted for us, so retrying can't
 *  help: the job goes dead immediately and recovery never resurrects it. */
const EMPTY_KEY_ERROR = "emptykey";

/** Ciphertext body has no entry for this user — never encrypted for us. Unlike
 *  emptykey this is structural (independent of key fetch), so it is always final. */
const EMPTY_FOR_ME_ERROR = "emptyforme";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isEmptyKeyError(e: unknown): boolean {
  return errorMessage(e) === EMPTY_KEY_ERROR;
}

function isEmptyForMeError(e: unknown): boolean {
  return errorMessage(e) === EMPTY_FOR_ME_ERROR;
}

/** Permanent when the message can never decrypt for this device.
 *  emptyforme: always (body has no slot for us).
 *  emptykey: only after a successful key fetch — before that (cold start,
 *  getusersinfo timeout) the sender's keys may simply be missing. */
function isPermanentFailure(e: unknown, roomCrypto: RoomCrypto | undefined): boolean {
  if (isEmptyForMeError(e)) return true;
  return isEmptyKeyError(e) && roomCrypto?.getKeysLoadState?.() === "loaded";
}

/** AES-SIV MAC mismatch ("AES-SIV: ciphertext verification failure!"): the
 *  ciphertext doesn't match any key we derive. It can still heal once (keys
 *  refetched after a rotation), so it is retried, but only this many times in
 *  total: re-queueing resets `attempts`, so without a separate counter such a
 *  message was re-queued on every key load / room open forever. */
const SIV_VERIFICATION_ERROR = "ciphertext verification failure";
export const MAX_SIV_FAILURES = 5;

function isSivVerificationError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return message.includes(SIV_VERIFICATION_ERROR);
}

function hasExhaustedSivRetries(job: DecryptionJob): boolean {
  return (job.sivFailures ?? 0) >= MAX_SIV_FAILURES;
}

function isUndecryptableJob(job: DecryptionJob): boolean {
  // emptyforme is final regardless of status — recovery used to reset attempts
  // on waiting jobs and loop forever.
  if (job.lastError === EMPTY_FOR_ME_ERROR) return true;
  return job.status === "dead" && (
    job.lastError === EMPTY_KEY_ERROR
    || hasExhaustedSivRetries(job)
  );
}

/**
 * Background worker that retries decryption of messages with temporarily
 * unavailable keys. Persists jobs in Dexie so retries survive page reloads.
 *
 * Two retry mechanisms:
 * 1. Polling backoff (fast tier: 2s/5s/10s, slow tier: 30s/2min/10min/1h)
 * 2. Event-driven: retryForRoom() called when keys arrive, retryAllWaiting() on online
 */
export class DecryptionWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private disposed = false;

  constructor(
    private db: ChatDatabase,
    private getRoomCrypto: GetRoomCrypto,
    private roomRepo?: RoomRepository,
    private fetchRawEvent?: FetchRawEvent,
    private preloadKeys?: PreloadKeys,
    private myAddress?: string,
  ) {}

  /** Enqueue a failed decryption for retry. Idempotent — skips if eventId already queued. */
  async enqueue(
    eventId: string,
    roomId: string,
    encryptedBody: string,
  ): Promise<void> {
    const existing = await this.db.decryptionQueue
      .where("eventId").equals(eventId).first();
    if (existing) return;

    await this.db.decryptionQueue.add({
      eventId,
      roomId,
      encryptedBody,
      status: "queued",
      attempts: 0,
      nextAttemptAt: Date.now() + FAST_BACKOFF_MS[0],
      createdAt: Date.now(),
    });

    this.scheduleNext();
  }

  /**
   * Decrypt a single persisted message immediately (user-initiated — e.g. the
   * refresh button on an "[encrypted]" bubble). Reads the ciphertext from the
   * message row, writes the plaintext back on success, and clears any queued
   * job. Returns true on success, false if there's nothing to decrypt or it
   * failed (keys still unavailable).
   *
   * A placeholder row with no stored ciphertext (written by the old bulk
   * room-load/scrollback paths) fetches its raw event from the server once
   * and persists it first, so it stays recoverable even if this attempt
   * fails. Lazy on purpose: only bubbles the user actually looks at pay the
   * round-trip, instead of a boot sweep over the whole history.
   */
  async decryptMessageNow(eventId: string): Promise<boolean> {
    const msg = await this.db.messages.where("eventId").equals(eventId).first();
    if (!msg) return false;
    const existingJob = await this.db.decryptionQueue.where("eventId").equals(eventId).first();
    if (existingJob && isUndecryptableJob(existingJob)) return false;

    let encryptedBody = msg.encryptedBody;
    if (!encryptedBody) {
      if (msg.content !== "[encrypted]" || msg.softDeleted || !this.fetchRawEvent) return false;
      const fetched = await this.fetchRawEvent(msg.roomId, eventId).catch(() => undefined);
      if (!fetched) return false;
      encryptedBody = JSON.stringify(fetched);
      await this.db.messages.update(msg.localId!, {
        encryptedBody,
        decryptionStatus: msg.decryptionStatus === "failed" ? "failed" : "pending",
      });
    }

    let roomCrypto: RoomCrypto | undefined;
    try {
      const raw = JSON.parse(encryptedBody);
      roomCrypto = await this.getRoomCrypto(msg.roomId);
      if (!roomCrypto) return false;

      const result = await roomCrypto.decryptEvent(raw);
      await this.writeDecrypted(msg, eventId, result.body);
      const job = await this.db.decryptionQueue.where("eventId").equals(eventId).first();
      if (job && job.status !== "processing") await this.db.decryptionQueue.delete(job.id!);
      return true;
    } catch (e) {
      if (isPermanentFailure(e, roomCrypto)) {
        await this.markUndecryptable(eventId, msg.roomId, encryptedBody, e).catch(() => {});
      } else if (isSivVerificationError(e)) {
        await this.recordSivFailure(eventId, msg.roomId, encryptedBody, e).catch(() => {});
      }
      return false;
    }
  }

  /** Count an AES-SIV failure of an out-of-queue decrypt against the message's
   *  total budget; the last allowed one kills the job for good. */
  private async recordSivFailure(
    eventId: string,
    roomId: string,
    encryptedBody: string,
    e: unknown,
  ): Promise<void> {
    await this.db.transaction(
      "rw",
      [this.db.messages, this.db.rooms, this.db.decryptionQueue],
      async () => {
        let job = await this.db.decryptionQueue.where("eventId").equals(eventId).first();
        if (job?.status === "processing" || (job && isUndecryptableJob(job))) return;
        if (!job) {
          const now = Date.now();
          const id = await this.db.decryptionQueue.add({
            eventId, roomId, encryptedBody, status: "waiting", attempts: 0,
            nextAttemptAt: now + FAST_BACKOFF_MS[0], createdAt: now,
          });
          job = await this.db.decryptionQueue.get(id);
          if (!job) return;
          this.scheduleNext();
        }
        const sivFailures = (job.sivFailures ?? 0) + 1;
        if (sivFailures >= MAX_SIV_FAILURES) {
          await this.commitFailure(job, e, true); // counts this failure → sivFailures = MAX
        } else {
          await this.db.decryptionQueue.update(job.id!, {
            sivFailures,
            lastError: String(e instanceof Error ? e.message : e),
          });
        }
      },
    );
  }

  /** Record a permanent failure for a message decrypted outside the queue:
   *  a dead job is the marker every recovery path checks before retrying. */
  private async markUndecryptable(
    eventId: string,
    roomId: string,
    encryptedBody: string,
    e: unknown,
  ): Promise<void> {
    await this.db.transaction(
      "rw",
      [this.db.messages, this.db.rooms, this.db.decryptionQueue],
      async () => {
        let job = await this.db.decryptionQueue.where("eventId").equals(eventId).first();
        if (job?.status === "processing") return;
        if (!job) {
          const now = Date.now();
          const id = await this.db.decryptionQueue.add({
            eventId, roomId, encryptedBody, status: "queued", attempts: 0, nextAttemptAt: now, createdAt: now,
          });
          job = await this.db.decryptionQueue.get(id);
          if (!job) return;
        }
        await this.commitFailure(job, e, true);
      },
    );
  }

  /** Process all ready jobs in the queue.
   *
   *  WEE-93: DB writes are batched per tick. Previously every job committed
   *  its results (message update, room preview, job delete) as separate
   *  transactions — a backlog tick of 20 jobs cost ~100+ IndexedDB
   *  transactions on slow Android. Now: one bulk "processing" mark, a pure
   *  decrypt phase with no DB writes, and one commit transaction per tick. */
  async tick(): Promise<void> {
    if (this.processing) return;
    this.processing = true;

    try {
      const now = Date.now();

      // Pick + bulk "processing" mark in ONE transaction so a concurrent
      // retryForRoom reset can't be clobbered between read and mark.
      // Latest-due first (`reverse`): a backlog is enqueued oldest -> newest,
      // so ascending order spent the first ticks on the oldest history while
      // the newest messages (sidebar preview, bottom of the open chat) waited.
      const jobs = await this.db.transaction("rw", this.db.decryptionQueue, async () => {
        const queuedJobs = await this.db.decryptionQueue
          .where("[status+nextAttemptAt]")
          .between(["queued", 0], ["queued", now], true, true)
          .reverse()
          .limit(BATCH_SIZE)
          .toArray();

        const remaining = BATCH_SIZE - queuedJobs.length;
        const waitingJobs = remaining > 0
          ? await this.db.decryptionQueue
              .where("[status+nextAttemptAt]")
              .between(["waiting", 0], ["waiting", now], true, true)
              .reverse()
              .limit(remaining)
              .toArray()
          : [];

        const picked = [...queuedJobs, ...waitingJobs];
        if (picked.length > 0) {
          await this.db.decryptionQueue
            .where("id")
            .anyOf(picked.map((j) => j.id!))
            .modify({ status: "processing" });
        }
        return picked;
      });

      if (jobs.length === 0) return;

      // Decrypt newest-enqueued first. During a catch-up burst events are
      // enqueued oldest -> newest, so `createdAt` desc approximates newest
      // message first — the ones the user is most likely looking at (bottom of
      // the open chat / the sidebar preview) resolve before older history.
      jobs.sort((a, b) => b.createdAt - a.createdAt);

      // One key request for the whole tick: the jobs span many rooms and are
      // decrypted one by one, each loading its sender's keys on its own.
      const parsed = jobs.map((job) => {
        try {
          return JSON.parse(job.encryptedBody) as Record<string, unknown>;
        } catch {
          return null; // reported per job below
        }
      });
      if (this.preloadKeys) {
        const addresses = eventKeyAddresses(parsed);
        if (addresses.length > 0) this.preloadKeys(addresses);
      }

      // Decrypt phase — pure crypto, no DB writes.
      const results: Array<{ job: DecryptionJob; ok: boolean; body?: string; error?: unknown; permanent?: boolean }> = [];
      for (const [i, job] of jobs.entries()) {
        let roomCrypto: RoomCrypto | undefined;
        try {
          const raw = parsed[i] ?? JSON.parse(job.encryptedBody);
          roomCrypto = await this.getRoomCrypto(job.roomId);
          if (!roomCrypto) throw new Error("Room crypto not available");
          const result = await roomCrypto.decryptEvent(raw);
          results.push({ job, ok: true, body: result.body });
        } catch (e) {
          results.push({ job, ok: false, error: e, permanent: isPermanentFailure(e, roomCrypto) });
        }
      }

      // Commit phase — one transaction for the whole tick.
      await this.db.transaction(
        "rw",
        [this.db.messages, this.db.rooms, this.db.decryptionQueue],
        async () => {
          for (const r of results) {
            try {
              if (r.ok) {
                await this.commitSuccess(r.job, r.body!);
              } else {
                await this.commitFailure(r.job, r.error, r.permanent);
              }
            } catch (err) {
              // Fault-tolerant: one bad job must not abort the whole commit.
              console.error("[decryption] commit failed for", r.job.eventId, err);
            }
          }
        },
      );
    } finally {
      this.processing = false;
      this.scheduleNext();
    }
  }

  /** Retry ALL jobs for a room (called when new keys arrive). Resets attempts. */
  retryForRoom(roomId: string): Promise<void> {
    return this.retryForRooms([roomId]);
  }

  async retryForRooms(roomIds: readonly string[]): Promise<void> {
    await this.db.decryptionQueue
      .where("roomId").anyOf(roomIds)
      .filter(j => j.status !== "processing" && !isUndecryptableJob(j))
      .modify({
        status: "queued",
        attempts: 0,
        nextAttemptAt: Date.now(),
      });
    this.scheduleNext();
  }

  /**
   * Re-enqueue PERSISTED messages still showing as encrypted for a room.
   *
   * The queue can drift from reality: a message that failed to decrypt during a
   * key/RPC outage (e.g. the 502 wave) is persisted with `decryptionStatus`
   * "pending"/"failed" and its ciphertext in `encryptedBody`, but its queue job
   * may have died, been pruned, or never existed in this DB state — so
   * {@link retryForRoom} (which only touches existing jobs) can't recover it and
   * the message stays "[encrypted]" forever. This scans the authoritative
   * `messages` table and (re)creates queue jobs from the stored ciphertext.
   * Returns the number of messages re-queued.
   */
  async recoverStuckMessages(roomId: string): Promise<number> {
    const rows = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, 0], [roomId, Infinity], true, true)
      .filter(
        (m) =>
          !!m.encryptedBody &&
          !!m.eventId &&
          (m.decryptionStatus === "pending" || m.decryptionStatus === "failed"),
      )
      .toArray();

    let count = 0;
    for (const m of rows) {
      if ((await this.requeueStuckMessage(m.eventId!, m.roomId, m.encryptedBody!)).requeued) count++;
    }
    if (count > 0) {
      console.info(`[decryption] recovered ${count} stuck message(s) for room ${roomId}`);
      this.scheduleNext();
    }
    return count;
  }

  /**
   * Re-queue ONLY the newest still-encrypted message per room — used for the
   * sidebar preview instead of decrypting the whole backlog.
   *
   * `rooms` given: newest stuck (pending OR failed) message of each of them —
   * called when keys arrive / a room activates, so the preview recovers without
   * dragging the room's entire history through the crypto worker.
   *
   * `rooms` omitted: newest `pending` message of EACH room — the boot sweep.
   * "failed" is terminal (MAX_ATTEMPTS reached), so the boot sweep leaves it;
   * only a room-scoped call (key arrival / room open) resurrects it.
   *
   * Messages below the newest are intentionally left "[encrypted]" and decrypt
   * lazily when their bubble scrolls into view (EncryptedMessageNotice), so we
   * never eagerly decrypt off-screen history. Returns the number re-queued.
   *
   * Reads go through `[roomId+decryptionStatus+timestamp]`: one reverse seek
   * per room and status, never a scan of the table or of a room's history.
   */
  async recoverLatestStuckMessages(rooms?: string | readonly string[]): Promise<number> {
    const latest: LocalMessage[] = [];
    if (rooms) {
      const roomIds = typeof rooms === "string" ? [rooms] : rooms;
      await this.db.transaction("r", this.db.messages, () => Promise.all(roomIds.map(async (roomId) => {
        const [pending, failed] = await Promise.all([this.newestStuck(roomId, "pending"), this.newestStuck(roomId, "failed")]);
        const newest = pending && failed
          ? (failed.timestamp > pending.timestamp ? failed : pending)
          : pending ?? failed;
        if (newest) latest.push(newest);
      })));
    } else {
      for (const room of await this.roomsWithDecryptionStatus()) {
        const m = await this.newestStuck(room, "pending");
        if (m) latest.push(m);
      }
    }
    if (latest.length === 0) return 0;

    // Why each message is still stuck: the previous attempt's error, so a
    // message re-queued over and over (keys refetched but still unusable)
    // shows its cause instead of a bare count.
    const reasons: string[] = [];
    // One rw transaction for the whole batch; requeueStuckMessage's own
    // transaction joins it as a sub-transaction.
    await this.db.transaction("rw", this.db.decryptionQueue, async () => {
      for (const m of latest) {
        const { requeued, lastError } = await this.requeueStuckMessage(m.eventId!, m.roomId, m.encryptedBody!);
        if (!requeued) continue;
        const reason = lastError ? lastError.slice(0, 200) : "no previous attempt";
        reasons.push(`${m.eventId} in ${m.roomId} (${m.decryptionStatus}): ${reason}`);
      }
    });
    const count = reasons.length;
    if (count > 0) {
      console.info(`[decryption] re-queued ${count} latest stuck message(s):\n  ${reasons.join("\n  ")}`);
      this.scheduleNext();
    }
    return count;
  }

  /** Newest message of `roomId` with this decryption status that can be
   *  re-queued (has ciphertext and an event id, not soft-deleted). */
  private newestStuck(roomId: string, status: "pending" | "failed"): Promise<LocalMessage | undefined> {
    return this.db.messages
      .where("[roomId+decryptionStatus+timestamp]")
      .between([roomId, status, -Infinity], [roomId, status, Infinity], true, true)
      .reverse()
      .filter((m) => !!m.encryptedBody && !!m.eventId && !m.softDeleted)
      .first();
  }

  /** Distinct room ids that have any row with a `decryptionStatus`. Skip-scan
   *  over the index: one key read per room. `[room, []]` sorts after every key
   *  of `room` (arrays sort above strings and numbers in IndexedDB). */
  private async roomsWithDecryptionStatus(): Promise<string[]> {
    const index = "[roomId+decryptionStatus+timestamp]";
    const rooms: string[] = [];
    let keys: unknown[] = await this.db.messages.orderBy(index).limit(1).keys();
    while (keys.length > 0) {
      const key = keys[0];
      if (!Array.isArray(key) || typeof key[0] !== "string") break;
      const room: string = key[0];
      rooms.push(room);
      keys = await this.db.messages.where(index).above([room, []]).limit(1).keys();
    }
    return rooms;
  }

  /** (Re)create a ready queue job for a persisted stuck message. Resets a
   *  dead/waiting job to queued; skips one that's currently processing.
   *  The read + write run in one rw transaction so the processing-skip guard
   *  is atomic against processJob (which flips status to "processing").
   *  Permanently undecryptable jobs (emptykey / emptyforme) are left dead —
   *  including a still-waiting emptyforme left by older builds that retried it.
   *  `lastError` is the reset job's previous failure, if any. */
  private async requeueStuckMessage(
    eventId: string,
    roomId: string,
    encryptedBody: string,
  ): Promise<{ requeued: boolean; lastError?: string }> {
    return this.db.transaction("rw", this.db.decryptionQueue, async () => {
      const existing = await this.db.decryptionQueue
        .where("eventId").equals(eventId).first();
      if (existing) {
        if (existing.status === "processing") {
          return { requeued: false, lastError: existing.lastError };
        }
        // emptyforme is always final; older sessions may still have it as
        // waiting/queued because recovery kept resetting attempts. Seal it
        // dead here so boot / room-open sweeps stop re-logging it forever.
        if (existing.lastError === EMPTY_FOR_ME_ERROR) {
          if (existing.status !== "dead") {
            await this.db.decryptionQueue.update(existing.id!, {
              status: "dead",
              nextAttemptAt: 0,
            });
          }
          return { requeued: false, lastError: existing.lastError };
        }
        if (isUndecryptableJob(existing)) {
          return { requeued: false, lastError: existing.lastError };
        }
        await this.db.decryptionQueue.update(existing.id!, {
          status: "queued",
          attempts: 0,
          nextAttemptAt: Date.now(),
          encryptedBody,
        });
        return { requeued: true, lastError: existing.lastError };
      }
      await this.db.decryptionQueue.add({
        eventId,
        roomId,
        encryptedBody,
        status: "queued",
        attempts: 0,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
      });
      return { requeued: true };
    });
  }

  /** Boot recovery: re-queue jobs left in "processing" by a previous session
   *  that died mid-tick. They are otherwise stranded forever — retryForRoom
   *  skips "processing" jobs and requeueStuckMessage refuses to touch them.
   *  Safe at init: no tick is running yet in this session. */
  async recoverOrphanedProcessing(): Promise<number> {
    const count = await this.db.decryptionQueue
      .where("status").equals("processing")
      .modify({ status: "queued", nextAttemptAt: Date.now() });
    if (count > 0) {
      console.info(`[decryption] recovered ${count} orphaned processing job(s)`);
    }
    return count;
  }

  /** Retry all queued/waiting jobs immediately (called on online transition). */
  async retryAllWaiting(): Promise<void> {
    await this.db.decryptionQueue
      .where("status").anyOf(["queued", "waiting"])
      .modify({ nextAttemptAt: Date.now() });
    this.scheduleNext();
  }

  /** Get queue statistics for diagnostics. */
  async getStats(): Promise<{
    queued: number;
    waiting: number;
    processing: number;
    dead: number;
    oldestDeadAge?: number;
  }> {
    const all = await this.db.decryptionQueue.toArray();
    const dead = all.filter(j => j.status === "dead");
    return {
      queued: all.filter(j => j.status === "queued").length,
      waiting: all.filter(j => j.status === "waiting").length,
      processing: all.filter(j => j.status === "processing").length,
      dead: dead.length,
      oldestDeadAge: dead.length
        ? Date.now() - Math.min(...dead.map(j => j.createdAt))
        : undefined,
    };
  }

  /** Stop the worker and clear timers. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Put the plaintext on the row, and in the chat list if this is the room's
   *  latest message. A Bastywin pairing message becomes a small system line. */
  private async writeDecrypted(msg: LocalMessage, eventId: string, body: string): Promise<void> {
    const systemMeta = pairingSystemMeta({
      roomId: msg.roomId, senderId: msg.senderId, isOwn: msg.senderId === this.myAddress, body,
    }) ?? undefined;
    const line = systemMeta && { content: PAIRING_LINE_CONTENT, type: MessageType.system, systemMeta };
    await this.db.messages.update(msg.localId!, {
      content: body,
      decryptionStatus: "ok",
      encryptedBody: undefined,
      ...line,
    });
    if (this.roomRepo) {
      await this.db.transaction("rw", [this.db.messages, this.db.rooms], () => this.updateRoomPreviewIfLatest(
        msg.roomId, eventId, line?.content ?? body, msg.senderId, line?.type ?? msg.type, msg.timestamp, systemMeta,
      ));
    }
  }

  /** Commit a successful decrypt — runs inside the tick's commit transaction. */
  private async commitSuccess(job: DecryptionJob, body: string): Promise<void> {
    // Update message content in DB
    const msg = await this.db.messages
      .where("eventId").equals(job.eventId).first();
    if (!msg) {
      // Message row not persisted yet (e.g. still sitting in the EventWriter
      // write buffer). Deleting the job here would discard the only retry
      // handle and leave the message "[encrypted]" until the next boot sweep
      // — back off and retry instead (bounded by MAX_ATTEMPTS).
      await this.commitFailure(job, new Error("message row not yet persisted"));
      return;
    }

    await this.writeDecrypted(msg, msg.eventId!, body);

    // Clear room-level decryption status
    try {
      const room = await this.db.rooms.where("id").equals(job.roomId).first();
      if (room && room.lastMessageEventId === job.eventId) {
        await this.db.rooms.update(job.roomId, {
          lastMessageDecryptionStatus: undefined,
        });
      }
    } catch { /* non-critical */ }

    // Remove completed job
    await this.db.decryptionQueue.delete(job.id!);
  }

  /** Commit a failed decrypt (backoff/dead) — runs inside the tick's commit
   *  transaction. `permanent` kills the job at once instead of backing off. */
  private async commitFailure(job: DecryptionJob, e: unknown, permanent = false): Promise<void> {
    const attempts = job.attempts + 1;
    const sivFailures = (job.sivFailures ?? 0) + (isSivVerificationError(e) ? 1 : 0);
    const isDead = permanent || attempts >= MAX_ATTEMPTS || sivFailures >= MAX_SIV_FAILURES;

    cryptoDebug("retry:fail", {
      eventId: job.eventId,
      roomId: job.roomId,
      attempts,
      sivFailures,
      isDead,
      error: e instanceof Error ? e.message : String(e),
    });

    let delay: number;
    if (attempts <= FAST_BACKOFF_MS.length) {
      delay = FAST_BACKOFF_MS[attempts - 1];
    } else {
      const slowIdx = Math.min(
        attempts - FAST_BACKOFF_MS.length - 1,
        SLOW_BACKOFF_MS.length - 1,
      );
      delay = SLOW_BACKOFF_MS[slowIdx];
    }
    const jitter = Math.random() * delay * 0.2;

    await this.db.decryptionQueue.update(job.id!, {
      status: isDead ? "dead" : "waiting",
      attempts,
      sivFailures,
      nextAttemptAt: isDead ? 0 : Date.now() + delay + jitter,
      lastError: String(e instanceof Error ? e.message : e),
    });

    // Mark message as failed if dead
    if (isDead) {
      const msg = await this.db.messages
        .where("eventId").equals(job.eventId).first();
      if (msg) {
        await this.db.messages.update(msg.localId!, {
          decryptionStatus: "failed",
        });
      }

      try {
        const room = await this.db.rooms.where("id").equals(job.roomId).first();
        if (room && room.lastMessageEventId === job.eventId) {
          await this.db.rooms.update(job.roomId, {
            lastMessageDecryptionStatus: "failed",
          });
        }
      } catch { /* non-critical */ }
    }
  }

  /** Update room preview if the decrypted message is the latest in the room */
  private async updateRoomPreviewIfLatest(
    roomId: string,
    eventId: string,
    decryptedBody: string,
    senderId: string,
    type: MessageType,
    timestamp: number,
    systemMeta?: LocalMessage["systemMeta"],
  ): Promise<void> {
    if (!this.roomRepo) return;
    try {
      const room = await this.roomRepo.getRoom(roomId);
      if (!room) return;
      // Only the room's TRUE latest message may (re)write the sidebar preview.
      // The previous fallback — "preview is a placeholder AND timestamp >=
      // lastMessageTimestamp" — let any not-yet-latest backlog message bump the
      // preview while catching up, so the list visibly flickered through old
      // messages (5 -> 4 -> 3 -> 2 -> 1) as the queue decrypted them oldest
      // first. `lastMessageEventId` is owned by EventWriter/decryptRoomPreviews
      // and always points at the newest event, so matching it is the single
      // authoritative signal that this decrypt belongs in the sidebar.
      if (room.lastMessageEventId === eventId) {
        let preview = decryptedBody;
        if (type === MessageType.image) preview = "[photo]";
        else if (type === MessageType.video) preview = "[video]";
        else if (type === MessageType.audio) preview = "[voice message]";
        else if (type === MessageType.file) preview = "[file]";
        else if (type === MessageType.poll) preview = "[poll]";
        await this.roomRepo.updateLastMessage(roomId, preview, timestamp, senderId, type, eventId, undefined, systemMeta);
      }
    } catch {
      // Non-critical — preview will be stale but messages still visible
    }
  }

  private scheduleNext(): void {
    if (this.disposed) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    void (async () => {
      try {
        if (this.disposed) return;
        const nextQueued = await this.db.decryptionQueue
          .where("[status+nextAttemptAt]")
          .between(["queued", 0], ["queued", Infinity], true, true)
          .first();

        if (this.disposed) return;
        const nextWaiting = await this.db.decryptionQueue
          .where("[status+nextAttemptAt]")
          .between(["waiting", 0], ["waiting", Infinity], true, true)
          .first();

        if (this.disposed) return;
        const candidates = [nextQueued, nextWaiting].filter(Boolean) as DecryptionJob[];
        if (candidates.length === 0) return;

        const nearest = Math.min(...candidates.map(j => j.nextAttemptAt));
        const delay = Math.max(0, nearest - Date.now());
        this.timer = setTimeout(() => this.tick(), Math.min(delay, 60_000));
      } catch {
        if (!this.disposed) {
          this.timer = setTimeout(() => this.tick(), 30_000);
        }
      }
    })();
  }
}
