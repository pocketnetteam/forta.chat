import { matrixSenderId, storedEventSender } from "@/shared/lib/matrix/event-sender";
import { mayHaveArrived, type ChatDatabase, type LocalMessage, type LocalRoom } from "./schema";
import type { MessageRepository } from "./message-repository";
import type { RoomRepository } from "./room-repository";
import type { UserRepository } from "./user-repository";
import {
  MessageType,
  type FileInfo,
  type ReplyTo,
  type PollInfo,
  type TransferInfo,
  type CallLinkInfo,
} from "@/entities/chat/model/types";
import { WriteBuffer, type BufferedWrite } from "./write-buffer";
import {
  DELETED_PREVIEW, isSentHere, listDate, placeholderRoom, showMineSince, showNewestInList, showsMessage, syncRoomPreview,
  writtenAt,
} from "./room-preview";
import { perfMark, perfMeasure } from "@/shared/lib/perf-markers";
import { tRaw } from "@/shared/lib/i18n";
import type { LinkPreview } from "@/entities/chat/model/types";

const URL_RE = /https?:\/\/[^\s<>]+/;

/** Callback type for fetching OG link preview metadata */
export type FetchPreviewFn = (url: string) => Promise<LinkPreview | null>;

// ---------------------------------------------------------------------------
// Types for parsed events coming from chat-store / Matrix SDK layer
// ---------------------------------------------------------------------------

/** A parsed message ready to be written to local DB */
export interface ParsedMessage {
  eventId: string;
  roomId: string;
  senderId: string;
  senderMatrixId?: string;
  content: string;
  timestamp: number;
  type: MessageType;
  fileInfo?: FileInfo;
  replyTo?: ReplyTo;
  forwardedFrom?: { senderId: string; senderName?: string };
  callInfo?: { callType: "voice" | "video"; missed: boolean; duration?: number };
  pollInfo?: PollInfo;
  transferInfo?: TransferInfo;
  /** External call-link card metadata (WEE-57) */
  callLinkInfo?: CallLinkInfo;
  /** Present when the message is our own echo (matched by clientId) */
  clientId?: string;
  linkPreview?: import("@/entities/chat/model/types").LinkPreview;
  /** Sender explicitly dismissed link preview — receiver should not generate one */
  noPreview?: boolean;
  deleted?: boolean;
  systemMeta?: LocalMessage["systemMeta"];
  /** Raw encrypted event JSON — stored for decryption retry when content is "[encrypted]" */
  encryptedRaw?: Record<string, unknown>;
  /** Reactions parsed from timeline — written to Dexie during bulk load */
  reactions?: Record<string, { count: number; users: string[]; myEventId?: string }>;
}

/** A parsed reaction event */
export interface ParsedReaction {
  eventId: string;       // ID of the reaction event itself
  targetEventId: string; // Message being reacted to
  emoji: string;
  senderAddress: string;
  isMine: boolean;       // true if this is our own reaction
}

/** A parsed edit event */
export interface ParsedEdit {
  /** Full sender of the Matrix replacement event, including its homeserver. */
  senderMatrixId: string;
  targetEventId: string;
  newContent: string;
  editTs?: number;  // origin_server_ts of edit event — for out-of-order guard
}

/** A parsed redaction (deletion) event */
export interface ParsedRedaction {
  redactedEventId: string;
  roomId: string;
}

/** A parsed read receipt */
export interface ParsedReceipt {
  eventId: string;
  readerAddress: string;
  roomId: string;
  /** Timestamp of the read message — used to advance the outbound watermark */
  timestamp: number;
}

type OnChangeCallback = (roomId: string) => void;

/** Still ciphertext, kept on the row for DecryptionWorker. */
function isEncryptedPending(row: LocalMessage): boolean {
  return row.content === "[encrypted]" && !!row.encryptedBody;
}

/** Buffered poll responses + end waiting for their poll.start to land. */
interface PendingPollEntry {
  votes: Map<string, { optionId: string; isMine: boolean }>;
  ended?: { endedBy: string };
  stashedAt: number;
}

// ---------------------------------------------------------------------------
// EventWriter — writes incoming Matrix events to local DB
// ---------------------------------------------------------------------------

/**
 * EventWriter handles the inbound path: server → local DB.
 *
 * It is called from the chat-store event handlers (handleTimelineEvent,
 * handleReceiptEvent, handleRedactionEvent) after events have been parsed
 * and decrypted. The EventWriter's job is purely DB writes + room metadata
 * updates.
 *
 * Future migration path:
 *   Phase 4 will move event parsing from chat-store into EventWriter,
 *   making it the single entry point for all inbound Matrix events.
 */
export class EventWriter {
  private onChange?: OnChangeCallback;

  /** In-memory cache: roomId → clearedAtTs (avoids Dexie read on every message) */
  private clearedAtTsCache = new Map<string, number>();

  /** Set the cleared-at timestamp for a room (called from chat-store on clear) */
  setClearedAtTs(roomId: string, ts: number): void {
    this.clearedAtTsCache.set(roomId, ts);
  }

  /** Get cached clearedAtTs for a room (sync — returns only what's in memory) */
  getClearedAtTs(roomId: string): number | undefined {
    return this.clearedAtTsCache.get(roomId);
  }

  /** Load clearedAtTs from Dexie for a room (on room open) */
  async loadClearedAtTs(roomId: string): Promise<number | undefined> {
    const ts = await this.roomRepo.getClearedAtTs(roomId);
    if (ts) this.clearedAtTsCache.set(roomId, ts);
    return ts;
  }

  constructor(
    private db: ChatDatabase,
    private messageRepo: MessageRepository,
    private roomRepo: RoomRepository,
    private userRepo: UserRepository,
    onChange?: OnChangeCallback,
    private fetchPreviewFn?: FetchPreviewFn,
  ) {
    this.onChange = onChange;
  }

  /** Set the callback invoked after a DB write */
  setOnChange(cb: OnChangeCallback): void {
    this.onChange = cb;
  }

  // ---------------------------------------------------------------------------
  // Batched writes
  // ---------------------------------------------------------------------------

  private writeBuffer: WriteBuffer | null = null;

  /** Buffered inbound reactions (WEE-93) — flushed in one transaction.
   *  Slightly longer delay than the message buffer so a reaction whose target
   *  message is still sitting in the message buffer lands AFTER it. */
  private reactionBuffer: WriteBuffer<ParsedReaction> | null = null;

  /**
   * Enable write batching. Creates an internal WriteBuffer that accumulates
   * messages and flushes them in a single Dexie transaction.
   */
  enableBatching(): void {
    this.disposeBuffer();
    this.writeBuffer = new WriteBuffer(
      (items) => this.flushBatch(items),
      { delayMs: 150, maxSize: 50 },
    );
    this.reactionBuffer = new WriteBuffer<ParsedReaction>(
      (items) => this.flushReactions(items),
      { delayMs: 500, maxSize: 100 },
    );
  }

  /**
   * Enqueue a message for batched write. Falls back to writeMessage()
   * if batching is not enabled.
   */
  async writeMessageBuffered(
    parsed: ParsedMessage,
    myAddress: string,
    activeRoomId: string | null,
  ): Promise<void> {
    if (!this.writeBuffer) {
      await this.writeMessage(parsed, myAddress, activeRoomId);
      return;
    }

    const localMsg = this.toLocalMessage(parsed);
    this.writeBuffer.enqueue({
      roomId: parsed.roomId,
      localMsg,
      parsed,
      myAddress,
      activeRoomId,
    });
  }

  /** True if the message buffer still holds events of `roomId`. */
  hasBufferedWritesFor(roomId: string): boolean {
    return this.writeBuffer?.hasPending((item) => item.roomId === roomId) ?? false;
  }

  /** Force-flush the write buffer immediately. No-op if batching not enabled. */
  async flushWriteBuffer(): Promise<void> {
    await this.writeBuffer?.flushNow();
    await this.reactionBuffer?.flushNow();
  }

  /** Flush remaining items and dispose the write buffer. */
  async disposeBuffer(): Promise<void> {
    if (this.writeBuffer) {
      await this.writeBuffer.dispose();
      this.writeBuffer = null;
    }
    if (this.reactionBuffer) {
      await this.reactionBuffer.dispose();
      this.reactionBuffer = null;
    }
  }

  /**
   * Flush a batch of buffered writes in a single Dexie transaction.
   * Calls onChange() once per unique roomId (not per message).
   *
   * NOTE: Transaction scope must include all tables accessed by
   * upsertFromServer, ensureRoomExists, and updateRoomPreview.
   * Currently: messages + rooms.
   */
  private async flushBatch(items: BufferedWrite[]): Promise<void> {
    perfMark("flush-batch:start");
    const changedRooms = new Set<string>();
    const insertedItems: BufferedWrite[] = [];
    // WEE-93: per-room coalescing within the batch. The room preview only needs
    // the newest message per room (updateLastMessage's monotonic guard would
    // discard the rest anyway), and ensureRoomExists only needs to run once per
    // room — not once per message (N db.rooms.get() reads on a backlog batch).
    const latestPerRoom = new Map<string, LocalMessage>();
    // Newest NON-encrypted-pending message per room: when the batch's newest
    // message is "[encrypted]", writing the newest plaintext first preserves
    // the sequential behaviour of keeping meaningful preview text instead of
    // the "[encrypted]" placeholder.
    const latestPlainPerRoom = new Map<string, LocalMessage>();

    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      for (const item of items) {
        try {
          const result = await this.messageRepo.upsertFromServer(item.localMsg, this.clearedAtTsCache.get(item.roomId));

          if (result === "inserted" || result === "updated") {
            const row = result === "inserted" ? item.localMsg : await this.storedRow(item.localMsg);
            const prev = latestPerRoom.get(item.roomId);
            // >= keeps the later batch item among equal timestamps — matches
            // sequential updateLastMessage semantics (its guard is strict <).
            if (!prev || writtenAt(row) >= writtenAt(prev)) {
              latestPerRoom.set(item.roomId, row);
            }
            if (!isEncryptedPending(row)) {
              const prevPlain = latestPlainPerRoom.get(item.roomId);
              if (!prevPlain || writtenAt(row) >= writtenAt(prevPlain)) {
                latestPlainPerRoom.set(item.roomId, row);
              }
            }
          }

          if (result === "inserted") {
            // NOTE: unreadCount is NOT incremented here. Matrix SDK's
            // getUnreadNotificationCount("total") is the single source of truth,
            // synced to Dexie via bulkSyncRooms during room refresh cycles.
            changedRooms.add(item.roomId);
            insertedItems.push(item);
          }
        } catch (err) {
          // Fault-tolerant: one corrupted message must not abort the entire batch.
          console.error("[EventWriter] flushBatch: failed to write message, skipping:", item.parsed.eventId, err);
        }
      }

      // One ensureRoomExists + (usually) one preview write per unique room.
      const arrived = items.map((item) => item.localMsg);
      for (const [roomId, latest] of latestPerRoom) {
        try {
          await this.showArrived(await this.ensureRoomExists(roomId), arrived, latest, latestPlainPerRoom.get(roomId));
        } catch (err) {
          console.error("[EventWriter] flushBatch: failed to update room preview, skipping:", roomId, err);
        }
      }
    });

    perfMark("flush-batch:end");
    perfMeasure("flush-batch", "flush-batch:start", "flush-batch:end");

    // Apply stashed edits for newly inserted messages (outside the transaction)
    for (const item of items) {
      if (item.parsed.eventId && this.pendingEdits.length) {
        await this.applyPendingEdit(item.parsed.eventId, item.roomId);
      }
      // Apply stashed poll votes/end for newly inserted poll.start messages
      if (
        item.parsed.eventId
        && item.parsed.type === MessageType.poll
        && this.pendingPollVotes.has(item.parsed.eventId)
      ) {
        await this.applyPendingPollUpdates(item.parsed.eventId);
      }
    }

    // Async link preview for inserted messages — parity with writeMessage().
    // Needed since the active room also writes through the buffer (WEE-93).
    for (const item of insertedItems) {
      const p = item.parsed;
      if (!p.linkPreview && !p.noPreview && p.type === MessageType.text && this.fetchPreviewFn) {
        const url = p.content.match(URL_RE)?.[0];
        if (url) {
          this.fetchAndStoreLinkPreview(url, item.localMsg);
        }
      }
    }

    // Notify once per unique room (outside the transaction)
    for (const roomId of changedRooms) {
      this.onChange?.(roomId);
    }
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  /**
   * Write a single incoming message to local DB.
   * Handles dedup (own echo via clientId, duplicate eventId).
   * Only increments unread for messages from OTHER users in NON-ACTIVE rooms.
   *
   * All writes (message upsert + room preview + unread increment) are wrapped
   * in a single Dexie transaction to prevent races with refreshRoomsImmediate.
   */
  async writeMessage(
    parsed: ParsedMessage,
    myAddress: string,
    activeRoomId: string | null,
  ): Promise<"inserted" | "updated" | "duplicate"> {
    const localMsg = this.toLocalMessage(parsed);
    const out = { result: "duplicate" as "inserted" | "updated" | "duplicate" };

    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      out.result = await this.messageRepo.upsertFromServer(localMsg, this.clearedAtTsCache.get(localMsg.roomId));

      if (out.result === "inserted" || out.result === "updated") {
        // Ensure room exists in Dexie before updating preview
        const room = await this.ensureRoomExists(parsed.roomId);
        await this.showArrived(room, [localMsg], out.result === "inserted" ? localMsg : await this.storedRow(localMsg));
      }

      // NOTE: unreadCount is NOT incremented here. Matrix SDK's
      // getUnreadNotificationCount("total") is the single source of truth,
      // synced to Dexie via bulkSyncRooms during room refresh cycles.
    });

    if (parsed.eventId && this.pendingEdits.length) await this.applyPendingEdit(parsed.eventId, parsed.roomId);
    if (out.result === "inserted") {
      // Apply any stashed poll votes/end that arrived before this poll.start
      if (parsed.eventId && parsed.type === MessageType.poll) {
        await this.applyPendingPollUpdates(parsed.eventId);
      }
      this.onChange?.(parsed.roomId);

      // Async link preview for incoming messages — skip if sender dismissed preview.
      if (!parsed.linkPreview && !parsed.noPreview && parsed.type === MessageType.text && this.fetchPreviewFn) {
        const url = parsed.content.match(URL_RE)?.[0];
        if (url) {
          this.fetchAndStoreLinkPreview(url, localMsg);
        }
      }
    }

    return out.result;
  }

  /**
   * Write a batch of messages (e.g., from initial room load or pagination).
   * More efficient than calling writeMessage one by one.
   */
  async writeMessages(messages: ParsedMessage[]): Promise<void> {
    if (messages.length === 0) return;

    const localMessages = messages.map((m) => this.toLocalMessage(m));
    const roomId = localMessages[0]?.roomId;
    const clearedAtTs = roomId ? this.clearedAtTsCache.get(roomId) : undefined;
    await this.messageRepo.bulkInsert(localMessages, clearedAtTs);

    // Update room preview with the latest message. In one transaction: a newer
    // message that comes in between would be overwritten.
    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      const latest = await this.latestOf(localMessages);
      const room = latest && await this.db.rooms.get(latest.roomId);
      if (room) await this.showArrived(room, localMessages, latest);
    });

    // Apply any stashed edits for messages that just landed
    for (const m of messages) {
      if (m.eventId && this.pendingEdits.length) {
        await this.applyPendingEdit(m.eventId, m.roomId);
      }
      // Apply any stashed poll votes/end for poll.start messages
      if (m.eventId && m.type === MessageType.poll && this.pendingPollVotes.has(m.eventId)) {
        await this.applyPendingPollUpdates(m.eventId);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Reactions
  // ---------------------------------------------------------------------------

  /** Apply a reaction to a message in the local DB.
   *  When batching is enabled, the reaction is enqueued and flushed together
   *  with other reactions in a single transaction (WEE-93) — a sync backlog
   *  of N reactions used to cost N separate read+write round-trips. */
  async writeReaction(reaction: ParsedReaction): Promise<void> {
    if (this.reactionBuffer) {
      this.reactionBuffer.enqueue(reaction);
      return;
    }
    await this.flushReactions([reaction]);
  }

  /** Flush buffered reactions: one read + one write per target message,
   *  all inside a single Dexie transaction. onChange fires once per room. */
  private async flushReactions(ops: ParsedReaction[]): Promise<void> {
    // Deterministic ordering: a reaction's target message may still be sitting
    // in the message buffer (e.g. reactionBuffer force-flushed at maxSize).
    // Land messages first so the getByEventId lookups below don't drop fresh
    // reactions whose targets are merely un-flushed.
    await this.writeBuffer?.flushNow();

    const changedRooms = new Set<string>();

    // Group by target message — one getByEventId + one updateReactions each.
    const byTarget = new Map<string, ParsedReaction[]>();
    for (const op of ops) {
      const list = byTarget.get(op.targetEventId);
      if (list) list.push(op);
      else byTarget.set(op.targetEventId, [op]);
    }

    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      for (const [targetEventId, list] of byTarget) {
        try {
          const msg = await this.messageRepo.getByEventId(targetEventId);
          if (!msg) continue; // target not in Dexie (yet) — same drop semantics as before

          const reactions = msg.reactions ?? {};
          let last: ParsedReaction | null = null;
          for (const reaction of list) {
            if (!reactions[reaction.emoji]) {
              reactions[reaction.emoji] = { count: 0, users: [] };
            }
            const data = reactions[reaction.emoji];
            if (!data.users.includes(reaction.senderAddress)) {
              data.users.push(reaction.senderAddress);
              data.count = data.users.length;
            }
            // Track our own reaction eventId for future removal
            if (reaction.isMine && reaction.eventId.startsWith("$")) {
              data.myEventId = reaction.eventId;
            }
            last = reaction;
          }

          await this.messageRepo.updateReactions(targetEventId, reactions);

          // Cascade: update room preview if this is the last message
          // (same transaction — rooms table is in scope).
          if (last) {
            await this.cascadeReactionToRoom(msg.roomId, targetEventId, {
              emoji: last.emoji,
              senderAddress: last.senderAddress,
              timestamp: Date.now(),
            });
          }

          changedRooms.add(msg.roomId);
        } catch (err) {
          // Fault-tolerant: one corrupted reaction must not abort the batch.
          console.error("[EventWriter] flushReactions: failed for target, skipping:", targetEventId, err);
        }
      }
    });

    for (const roomId of changedRooms) {
      this.onChange?.(roomId);
    }
  }

  /** Remove a reaction (redaction of a reaction event) */
  async removeReaction(
    targetEventId: string,
    emoji: string,
    senderAddress: string,
  ): Promise<void> {
    const msg = await this.messageRepo.getByEventId(targetEventId);
    if (!msg?.reactions?.[emoji]) return;

    const data = msg.reactions[emoji];
    data.users = data.users.filter((u) => u !== senderAddress);
    data.count = data.users.length;

    if (data.count === 0) {
      delete msg.reactions[emoji];
    } else {
      // Clear myEventId if it was our reaction
      if (data.myEventId) {
        delete data.myEventId;
      }
    }

    await this.messageRepo.updateReactions(targetEventId, msg.reactions);

    // Cascade: recalculate room reaction from remaining (non-blocking)
    const lastReaction = this.pickLastReaction(msg.reactions);
    this.cascadeReactionToRoom(msg.roomId, targetEventId, lastReaction).catch(() => {});

    this.onChange?.(msg.roomId);
  }

  // ---------------------------------------------------------------------------
  // Poll votes
  // ---------------------------------------------------------------------------

  /** Poll votes/ends whose poll.start hasn't landed in Dexie yet.
   *  Keyed by pollEventId. Vote uses last-wins per voter (MSC3381). */
  private pendingPollVotes = new Map<string, PendingPollEntry>();
  private static readonly PENDING_POLL_TTL_MS = 5 * 60_000;
  private static readonly PENDING_POLL_MAX_SIZE = 200;

  /** Persist a poll vote to the local DB.
   *  When the corresponding poll.start hasn't arrived yet (race during initial
   *  timeline pagination), stash the vote and replay it once the poll message
   *  lands. Without this guard, early-arriving responses would silently drop.
   *
   *  The read+update is wrapped in a `rw` transaction so a concurrent vote on
   *  the same poll (e.g. a fresh inbound response interleaving with a replay
   *  batch) can't last-write-wins one of the votes away. */
  async writePollVote(
    pollEventId: string,
    voterAddress: string,
    optionId: string,
    isMine: boolean,
  ): Promise<void> {
    const out = { roomId: null as string | null, stashed: false };

    await this.db.transaction("rw", [this.db.messages], async () => {
      const msg = await this.messageRepo.getByEventId(pollEventId);
      if (!msg?.pollInfo) {
        out.stashed = true;
        return;
      }
      const pollInfo = this.applyVoteToPollInfo(msg.pollInfo, voterAddress, optionId, isMine);
      await this.messageRepo.updatePollInfo(pollEventId, pollInfo);
      out.roomId = msg.roomId;
    });

    if (out.stashed) {
      this.stashPollVote(pollEventId, voterAddress, optionId, isMine);
      return;
    }
    if (out.roomId) this.onChange?.(out.roomId);
  }

  /** Persist poll end to the local DB.
   *  Same race window as writePollVote — stash if poll.start hasn't landed.
   *  Read+update wrapped in a transaction for the same reason. */
  async writePollEnd(pollEventId: string, endedByAddress: string): Promise<void> {
    const out = { roomId: null as string | null, stashed: false };

    await this.db.transaction("rw", [this.db.messages], async () => {
      const msg = await this.messageRepo.getByEventId(pollEventId);
      if (!msg?.pollInfo) {
        out.stashed = true;
        return;
      }
      const pollInfo = { ...msg.pollInfo, ended: true, endedBy: endedByAddress };
      await this.messageRepo.updatePollInfo(pollEventId, pollInfo);
      out.roomId = msg.roomId;
    });

    if (out.stashed) {
      this.stashPollEnd(pollEventId, endedByAddress);
      return;
    }
    if (out.roomId) this.onChange?.(out.roomId);
  }

  /** Apply any stashed poll votes/end for a poll message that just landed.
   *  Called after writeMessage / writeMessages / flushBatch inserts a poll.start.
   *  Wrapped in the same `rw` transaction so it can't race with a fresh inbound
   *  vote for the same poll. */
  async applyPendingPollUpdates(pollEventId: string): Promise<void> {
    const pending = this.pendingPollVotes.get(pollEventId);
    if (!pending) return;
    this.pendingPollVotes.delete(pollEventId);

    const out = { roomId: null as string | null };

    await this.db.transaction("rw", [this.db.messages], async () => {
      const msg = await this.messageRepo.getByEventId(pollEventId);
      if (!msg?.pollInfo) {
        // Poll was redacted or never landed in this window — drop stashed
        // updates rather than re-stashing (could loop forever).
        console.warn("[EventWriter] applyPendingPollUpdates: poll vanished, dropping stashed updates", pollEventId);
        return;
      }

      let pollInfo = { ...msg.pollInfo, votes: { ...msg.pollInfo.votes } };
      for (const [voter, { optionId, isMine }] of pending.votes) {
        pollInfo = this.applyVoteToPollInfo(pollInfo, voter, optionId, isMine);
      }
      if (pending.ended) {
        pollInfo = { ...pollInfo, ended: true, endedBy: pending.ended.endedBy };
      }

      await this.messageRepo.updatePollInfo(pollEventId, pollInfo);
      out.roomId = msg.roomId;
    });

    if (out.roomId) this.onChange?.(out.roomId);
  }

  private applyVoteToPollInfo(
    base: NonNullable<LocalMessage["pollInfo"]>,
    voterAddress: string,
    optionId: string,
    isMine: boolean,
  ): NonNullable<LocalMessage["pollInfo"]> {
    const votes: Record<string, string[]> = { ...base.votes };
    for (const key of Object.keys(votes)) {
      votes[key] = votes[key].filter(v => v !== voterAddress);
    }
    if (!votes[optionId]) votes[optionId] = [];
    votes[optionId] = [...votes[optionId], voterAddress];

    return {
      ...base,
      votes,
      ...(isMine ? { myVote: optionId } : {}),
    };
  }

  private stashPollVote(
    pollEventId: string,
    voterAddress: string,
    optionId: string,
    isMine: boolean,
  ): void {
    const entry: PendingPollEntry = this.pendingPollVotes.get(pollEventId) ?? {
      votes: new Map(),
      stashedAt: Date.now(),
    };
    entry.votes.set(voterAddress, { optionId, isMine });
    entry.stashedAt = Date.now();
    this.pendingPollVotes.set(pollEventId, entry);
    this.evictStalePendingPolls();
  }

  private stashPollEnd(pollEventId: string, endedByAddress: string): void {
    const entry: PendingPollEntry = this.pendingPollVotes.get(pollEventId) ?? {
      votes: new Map(),
      stashedAt: Date.now(),
    };
    entry.ended = { endedBy: endedByAddress };
    entry.stashedAt = Date.now();
    this.pendingPollVotes.set(pollEventId, entry);
    this.evictStalePendingPolls();
  }

  private evictStalePendingPolls(): void {
    const now = Date.now();
    for (const [key, entry] of this.pendingPollVotes) {
      if (now - entry.stashedAt > EventWriter.PENDING_POLL_TTL_MS) {
        this.pendingPollVotes.delete(key);
      }
    }
    if (this.pendingPollVotes.size > EventWriter.PENDING_POLL_MAX_SIZE) {
      const sorted = [...this.pendingPollVotes.entries()]
        .sort((a, b) => a[1].stashedAt - b[1].stashedAt);
      const toRemove = sorted.slice(0, sorted.length - EventWriter.PENDING_POLL_MAX_SIZE);
      for (const [key] of toRemove) {
        this.pendingPollVotes.delete(key);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Edits
  // ---------------------------------------------------------------------------

  private pendingEdits: Array<{ roomId: string; edit: ParsedEdit; stashedAt: number }> = [];
  private static readonly PENDING_EDIT_TTL_MS = 5 * 60_000;
  private static readonly PENDING_EDIT_MAX_SIZE = 200;

  private stashEdit(roomId: string, edit: ParsedEdit): void {
    const now = Date.now();
    const fresh = this.pendingEdits.filter((entry) => now - entry.stashedAt <= EventWriter.PENDING_EDIT_TTL_MS);
    const same = fresh.find((entry) => entry.roomId === roomId
      && entry.edit.targetEventId === edit.targetEventId && entry.edit.senderMatrixId === edit.senderMatrixId);
    if (same && (same.edit.editTs ?? 0) > (edit.editTs ?? 0)) return;
    this.pendingEdits = [...fresh.filter((entry) => entry !== same), { roomId, edit, stashedAt: now }]
      .slice(-EventWriter.PENDING_EDIT_MAX_SIZE);
  }

  /** Backfill author metadata alone when history skips decrypting an already cached original. */
  async rememberOriginalSenders(
    roomId: string,
    originals: ReadonlyArray<{ localId: number; eventId: string; senderMatrixId: string }>,
  ): Promise<void> {
    await this.db.transaction("rw", this.db.messages, async () => {
      const current = await this.db.messages.bulkGet(originals.map((original) => original.localId));
      for (const [index, original] of originals.entries()) {
        const row = current[index];
        if (!row || row.roomId !== roomId || row.eventId !== original.eventId || row.senderMatrixId) continue;
        const retained = storedEventSender(row.encryptedBody, original.eventId, roomId);
        if (retained && retained !== original.senderMatrixId) continue;
        await this.db.messages.update(original.localId, { senderMatrixId: original.senderMatrixId });
      }
    });
    for (const original of originals) await this.applyPendingEdit(original.eventId, roomId);
  }

  /** Authorize and apply a replacement atomically. originalSender is from an independent
   * copy of the base event in this room, never from the replacement's content. */
  async writeEdit(roomId: string, edit: ParsedEdit, originalSender?: string): Promise<boolean> {
    if (!matrixSenderId(edit.senderMatrixId)) return false;
    const result = await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      const targets = await this.db.messages.where("eventId").equals(edit.targetEventId)
        .filter((msg) => msg.roomId === roomId).limit(2).toArray();
      if (targets.length > 1) return false;
      const target = targets[0];
      if (!target) {
        this.stashEdit(roomId, edit);
        // A verified original in this history page can be shown before its first DB insert.
        return originalSender === edit.senderMatrixId ? "verified" : false;
      }
      const authors = [
        target.senderMatrixId,
        storedEventSender(target.encryptedBody, edit.targetEventId, roomId),
        originalSender,
      ].filter((id): id is string => id !== undefined);
      if (!authors.length) {
        this.stashEdit(roomId, edit);
        return false;
      }
      if (!target.localId || !authors.every((id) => id === edit.senderMatrixId)) return false;
      if (target.lastEditTs !== undefined && (edit.editTs ?? 0) < target.lastEditTs) return false;

      await this.db.messages.update(target.localId, {
        senderMatrixId: edit.senderMatrixId, content: edit.newContent, edited: true,
        version: target.version + 1,
        ...(edit.editTs !== undefined ? { lastEditTs: edit.editTs } : {}),
      });
      await syncRoomPreview(this.db, target.localId);
      return true;
    });
    if (result === true) this.onChange?.(roomId);
    return !!result;
  }

  /** Replay only the replacements for the original that has just been written. */
  async applyPendingEdit(eventId: string, roomId: string): Promise<void> {
    if (!this.pendingEdits.length) return;
    const matches = (entry: { roomId: string; edit: ParsedEdit }) =>
      entry.roomId === roomId && entry.edit.targetEventId === eventId;
    const pending = this.pendingEdits.filter(matches);
    if (!pending.length) return;
    this.pendingEdits = this.pendingEdits.filter((entry) => !matches(entry));
    for (const entry of pending) {
      if (Date.now() - entry.stashedAt <= EventWriter.PENDING_EDIT_TTL_MS) await this.writeEdit(roomId, entry.edit);
    }
  }

  // ---------------------------------------------------------------------------
  // Redactions (deletions)
  // ---------------------------------------------------------------------------

  /** Mark a message as soft-deleted and update room preview if needed.
   *
   *  WEE-43: redaction rollback was silently no-op'd by `updateLastMessage`'s
   *  monotonic guard whenever the previous non-redacted message had an older
   *  timestamp than the now-deleted lastMessage. We now (a) only touch the
   *  preview when the redacted event WAS the lastMessage, (b) force-bypass the
   *  monotonic guard on rollback, and (c) clear every lastMessage* field when
   *  no non-redacted message remains so the sidebar shows the "no messages"
   *  hint rather than a stale "deleted" placeholder. */
  async writeRedaction(redaction: ParsedRedaction): Promise<void> {
    // Wrap soft-delete + preview rollback in a single transaction so a
    // concurrent inbound message can't overwrite lastMessage* between our
    // `getRoom` read and the `markLastMessageDeleted` write,
    // which would otherwise either revive a deleted preview or wipe a freshly
    // arrived one.
    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      await this.messageRepo.softDelete(redaction.redactedEventId);

      // Mark replyTo.deleted on messages referencing the redacted one in Dexie
      await this.messageRepo.markReplyDeleted(redaction.redactedEventId);

      const room = await this.roomRepo.getRoom(redaction.roomId);
      const wasLastMessage = room?.lastMessageEventId === redaction.redactedEventId;

      // Only touch the preview when the redacted event was actually the
      // lastMessage of the room — otherwise the preview already points at a
      // newer message and must stay untouched.
      if (wasLastMessage) {
        // Show the deletion in the chat-list preview (Telegram-style) — always,
        // not just when there's no earlier message. The previous behaviour
        // (roll back to an older message, or blank the row) hid the fact that
        // the latest message was deleted. This is an EXPLICIT redaction signal,
        // not the empty-text inference WEE-43 guarded against, so "🚫 Message
        // deleted" is always correct. A newer inbound message overwrites the
        // slot normally.
        await this.roomRepo.markLastMessageDeleted(redaction.roomId);
      }
    });

    this.onChange?.(redaction.roomId);
  }

  /** Discard an own message whose send failed («Отменить» on the failed
   *  bubble): no «Сообщение удалено» placeholder, see discardUnsent.
   *  Returns false, touching nothing, unless the message is failed and local-only
   *  with no op mid-send. */
  async discardFailedMessage(clientId: string): Promise<boolean> {
    const inFlight = await this.db.pendingOps.where("clientId").equals(clientId)
      .filter((op) => op.status === "syncing").count();
    return inFlight === 0 && this.discardUnsent(clientId, ["failed"], true);
  }

  /** Delete an own message the server has not confirmed yet, see discardUnsent.
   *  Returns false when `clientId` is not such a message (any more). */
  async deleteUnsentMessage(clientId: string, forEveryone: boolean): Promise<boolean> {
    return this.discardUnsent(clientId, ["failed", "pending", "syncing", "cancelled"], forEveryone);
  }

  /** Edit an own message the server has not confirmed yet. If it never left the
   *  device, the outbox gets the new text and the recipient does not see the old
   *  one. Otherwise SyncEngine sends an edit once the event ID is known.
   *  Returns false when `clientId` is not such a message (any more). */
  async editUnsentMessage(clientId: string, newContent: string): Promise<boolean> {
    const roomId = await this.db.transaction(
      "rw",
      [this.db.messages, this.db.rooms, this.db.pendingOps],
      async () => {
        const msg = await this.messageRepo.getByClientId(clientId);
        if (!msg?.localId || msg.eventId || msg.softDeleted) return null;
        const ops = await this.db.pendingOps.where("clientId").equals(clientId).toArray();
        // A call link or a file is sent with another body than the bubble shows.
        const canReplace = ops.every((op) => op.type === "send_message" && !mayHaveArrived(op)
          && op.payload.content === msg.content);
        if (canReplace) {
          for (const op of ops) await this.db.pendingOps.update(op.id!, { payload: { ...op.payload, content: newContent } });
        }
        await this.db.messages.update(msg.localId, {
          content: newContent, version: msg.version + 1,
          ...(canReplace ? {} : { edited: true, editWhenConfirmed: true }),
        });
        await syncRoomPreview(this.db, msg.localId);
        return msg.roomId;
      },
    );
    if (roomId) this.onChange?.(roomId);
    return roomId !== null;
  }

  /** Take an own message without a server ID out of the chat and the outbox: it
   *  is not sent (again). If the server may have it although no answer came, the
   *  row stays, hidden, to recognise the echo: the bubble does not come back, and
   *  SyncEngine deletes the event there (`forEveryone`). The chat-list preview
   *  that still shows the message rolls back to the newest remaining one. */
  private async discardUnsent(
    clientId: string, statuses: LocalMessage["status"][], forEveryone: boolean,
  ): Promise<boolean> {
    let roomId: string | undefined;
    const discarded = await this.db.transaction(
      "rw",
      [this.db.messages, this.db.rooms, this.db.pendingOps],
      async () => {
        const msg = await this.messageRepo.getByClientId(clientId);
        if (!msg || !statuses.includes(msg.status) || msg.eventId || msg.localId == null) return false;
        const ops = await this.db.pendingOps.where("clientId").equals(clientId).toArray();

        roomId = msg.roomId;
        if (msg.redactWhenConfirmed || ops.some(mayHaveArrived)) {
          await this.messageRepo.softDelete(clientId);
          await this.messageRepo.markReplyDeleted(clientId);
          await this.db.messages.update(msg.localId, { status: "failed", redactWhenConfirmed: forEveryone || undefined });
        } else {
          await this.db.messages.delete(msg.localId);
        }
        await this.db.pendingOps.bulkDelete(ops.map((op) => op.id!));

        if (showsMessage(await this.roomRepo.getRoom(msg.roomId), msg)) await showNewestInList(this.db, msg.roomId);
        return true;
      },
    );

    if (discarded && roomId) this.onChange?.(roomId);
    return discarded;
  }

  // ---------------------------------------------------------------------------
  // Read receipts
  // ---------------------------------------------------------------------------

  /** Update outbound read watermark for a room (someone read our message) */
  async writeReceipt(receipt: ParsedReceipt): Promise<void> {
    // Advance the outbound watermark — all our messages with ts <= receipt.timestamp
    // are now considered "read" (derived, no per-message update needed)
    await this.roomRepo.updateOutboundWatermark(receipt.roomId, receipt.timestamp);
    this.onChange?.(receipt.roomId);
  }

  // ---------------------------------------------------------------------------
  // Sync metadata
  // ---------------------------------------------------------------------------

  /** Store the Matrix sync token for delta sync on reconnect */
  async saveSyncToken(token: string): Promise<void> {
    await this.db.syncState.put({ key: "sync_token", value: token });
    await this.db.syncState.put({ key: "last_sync_at", value: Date.now() });
  }

  /** Get the stored sync token */
  async getSyncToken(): Promise<string | undefined> {
    const entry = await this.db.syncState.get("sync_token");
    return entry?.value as string | undefined;
  }

  /** Get the last sync timestamp */
  async getLastSyncAt(): Promise<number | undefined> {
    const entry = await this.db.syncState.get("last_sync_at");
    return entry?.value as number | undefined;
  }

  // ---------------------------------------------------------------------------
  // Room updates
  // ---------------------------------------------------------------------------

  /** Increment unread count for a room (when message arrives in non-active room).
   *  Uses atomic modify() to prevent race with concurrent markAsRead(). */
  async incrementUnread(roomId: string): Promise<void> {
    await this.db.rooms.where("id").equals(roomId)
      .modify((room: import("./schema").LocalRoom) => { room.unreadCount++; });
  }

  /** Reset unread count (user opened the room) */
  async clearUnread(roomId: string): Promise<void> {
    await this.roomRepo.setUnreadCount(roomId, 0);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Fire-and-forget: fetch OG preview for a URL and patch the Dexie record. */
  private fetchAndStoreLinkPreview(url: string, localMsg: LocalMessage): void {
    if (!this.fetchPreviewFn) return;
    this.fetchPreviewFn(url).then(preview => {
      if (!preview) return;
      const key = localMsg.eventId
        ? this.messageRepo.getByEventId(localMsg.eventId).then(m => m?.localId)
        : Promise.resolve(localMsg.localId);

      return key.then(localId => {
        if (!localId) return;
        return this.db.messages.update(localId, { linkPreview: preview });
      });
    }).catch(() => { /* preview fetch failed — non-critical */ });
  }

  /** Convert a ParsedMessage to a LocalMessage for DB insertion */
  private toLocalMessage(parsed: ParsedMessage): LocalMessage {
    const isPlaceholder = parsed.content === "[encrypted]";
    const isEncrypted = isPlaceholder && parsed.encryptedRaw;
    if (isPlaceholder && !parsed.encryptedRaw) {
      // Caller dropped the ciphertext. Still mark the row "pending" (not "ok")
      // so it is visibly undecrypted and a later write carrying the raw event
      // or plaintext can repair it (see encryptedRepairPatch).
      console.warn("[EventWriter] \"[encrypted]\" message written without encryptedRaw:", parsed.eventId);
    }
    return {
      eventId: parsed.eventId,
      clientId: parsed.clientId ?? `srv_${parsed.eventId}`,
      roomId: parsed.roomId,
      senderId: parsed.senderId,
      senderMatrixId: matrixSenderId(parsed.senderMatrixId),
      content: parsed.content,
      timestamp: parsed.timestamp,
      type: parsed.type,
      status: "synced",
      version: 1,
      softDeleted: false,
      serverTs: parsed.timestamp,
      fileInfo: parsed.fileInfo,
      replyTo: parsed.replyTo,
      forwardedFrom: parsed.forwardedFrom,
      callInfo: parsed.callInfo,
      pollInfo: parsed.pollInfo,
      transferInfo: parsed.transferInfo,
      callLinkInfo: parsed.callLinkInfo,
      linkPreview: parsed.linkPreview,
      deleted: parsed.deleted,
      systemMeta: parsed.systemMeta,
      reactions: parsed.reactions,
      // Decryption retry metadata
      encryptedBody: isEncrypted ? JSON.stringify(parsed.encryptedRaw) : undefined,
      decryptionStatus: isPlaceholder ? "pending" : "ok",
    };
  }

  /** Generate preview text from message type and content */
  private getPreviewText(
    type: MessageType,
    content: string,
    fileInfo?: { name?: string },
  ): string {
    if (type === MessageType.image) return tRaw("message.photo");
    if (type === MessageType.video) return tRaw("message.video");
    if (type === MessageType.audio) return tRaw("message.voiceMessage");
    if (type === MessageType.videoCircle) return tRaw("message.videoMessage");
    if (type === MessageType.file) return fileInfo?.name || tRaw("message.file");
    if (type === MessageType.poll) return tRaw("message.poll");
    // The amount of a legacy JSON transfer is unverified — never show it.
    if (type === MessageType.transfer) return `${tRaw("message.transfer")} PKOIN`;
    if (type === MessageType.callLink) return content; // "📞 <label>" — already human-readable
    return content;
  }

  /** Show the latest of the messages that came in, unless the list has a later one.
   *
   *  A push shows a message before it is here, with the time at which the phone got
   *  it. What was written since looks older than that, and the list would stay at
   *  "New message": so when the message comes, its own time is set first. */
  private async showArrived(
    room: LocalRoom, arrived: LocalMessage[], latest: LocalMessage, latestPlain?: LocalMessage,
  ): Promise<void> {
    const shownId = room.lastMessageEventId;
    const shown = shownId ? arrived.find((message) => message.eventId === shownId) : undefined;
    if (shown && shownId !== latest.eventId) await this.updateRoomPreview(await this.storedRow(shown));
    if (latestPlain && latestPlain.eventId !== latest.eventId) await this.updateRoomPreview(latestPlain);
    await this.updateRoomPreview(latest);
    if (shown) await showMineSince(this.db, room, writtenAt(latest));
  }

  /** The message of a page that was written last. The server's order is another
   *  one if a message of mine had to wait for the network. */
  private async latestOf(messages: LocalMessage[]): Promise<LocalMessage | undefined> {
    let latest: LocalMessage | undefined;
    for (const message of [...messages].sort((a, b) => b.timestamp - a.timestamp)) {
      if (latest && message.timestamp <= writtenAt(latest)) break;
      const row = await this.storedRow(message);
      if (!latest || writtenAt(row) > writtenAt(latest)) latest = row;
    }
    return latest;
  }

  /** A message that was here before this write: its row can know more than the
   *  event — sent from here, edited, deleted, decrypted. */
  private async storedRow(written: LocalMessage): Promise<LocalMessage> {
    return (written.eventId && await this.messageRepo.getByEventId(written.eventId)) || written;
  }

  /** Update room metadata after a new message.
   *  Fault-tolerant: if preview generation fails for any reason (corrupt content,
   *  missing fields), falls back to a safe placeholder so the sidebar never shows
   *  an empty grey strip. */
  private async updateRoomPreview(row: LocalMessage): Promise<void> {
    const show = (preview: string) => this.roomRepo.updateLastMessage(
      row.roomId,
      preview,
      listDate(row),
      row.senderId,
      row.type,
      row.eventId ?? undefined,
      row.callInfo,
      row.systemMeta,
      isSentHere(row) ? row : undefined,
    );
    // Redacted message re-synced from the server (content stripped). Show the
    // deletion in the preview instead of its now-empty body — matches
    // writeRedaction's sentinel so a reload/sync can't blank a deleted last
    // message. updateLastMessage's monotonic guard still prevents an older
    // redacted event from overwriting a newer preview.
    if (row.deleted || row.softDeleted) {
      await show(DELETED_PREVIEW);
      return;
    }

    let preview: string;
    try {
      preview = this.getPreviewText(row.type, row.content, row.fileInfo);
    } catch (err) {
      console.error("[EventWriter] getPreviewText failed, using fallback:", row.eventId, err);
      preview = "[message]";
    }

    // Encrypted message awaiting decryption: keep the old sidebar preview text
    // (or show a placeholder) instead of blanking it. DecryptionWorker will
    // call updateRoomPreview again once decrypted with the real content.
    const isPending = isEncryptedPending(row);

    // Guard: never store an empty/whitespace-only preview.
    if (!preview || !preview.trim()) {
      preview = isPending ? "[encrypted]" : "[message]";
    }

    // For encrypted pending: update room metadata (timestamp, sender, etc.)
    // but preserve the existing preview text if it was meaningful.
    if (isPending) {
      const existingRoom = await this.db.rooms.get(row.roomId);
      const hasGoodPreview = existingRoom?.lastMessagePreview
        && existingRoom.lastMessagePreview.trim()
        && existingRoom.lastMessagePreview !== "[encrypted]";

      // Keep the old preview text if it exists, otherwise use placeholder
      await show(hasGoodPreview ? existingRoom!.lastMessagePreview! : preview);

      await this.db.rooms.update(row.roomId, {
        lastMessageDecryptionStatus: "pending",
      });
    } else {
      await show(preview);
    }
  }

  /** Cascade reaction change to room preview if target is the last message */
  private async cascadeReactionToRoom(
    roomId: string,
    targetEventId: string,
    reaction: import("./schema").LocalRoom["lastMessageReaction"],
  ): Promise<void> {
    const room = await this.roomRepo.getRoom(roomId);
    if (!room || room.lastMessageEventId !== targetEventId) return;
    await this.roomRepo.updateLastMessageReaction(roomId, reaction);
  }

  /** Ensure a minimal room row exists in Dexie.
   *  When a message arrives before fullRoomRefresh has upserted the room,
   *  updateLastMessage / setUnreadCount would silently no-op. This creates
   *  a placeholder row so those writes succeed. refreshRoomsImmediate will
   *  later fill in metadata (name, avatar, members) via updateRoom. */
  private async ensureRoomExists(roomId: string): Promise<LocalRoom> {
    const existing = await this.db.rooms.get(roomId);
    if (existing) return existing;
    const room = placeholderRoom(roomId);
    await this.db.rooms.put(room);
    return room;
  }

  /** Pick the most recent reaction from remaining reactions map */
  private pickLastReaction(
    reactions: LocalMessage["reactions"],
  ): import("./schema").LocalRoom["lastMessageReaction"] {
    if (!reactions) return null;
    for (const [emoji, data] of Object.entries(reactions)) {
      if (data.users.length > 0) {
        return {
          emoji,
          senderAddress: data.users[data.users.length - 1],
          timestamp: Date.now(),
        };
      }
    }
    return null;
  }
}
