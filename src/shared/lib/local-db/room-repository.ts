import Dexie from "dexie";
import type { ChatDatabase, LocalRoom, LocalMessageStatus } from "./schema";
import { MessageType } from "@/entities/chat/model/types";

/**
 * The row an `updating` hook is about to store. Dexie reports a nested object's
 * changes as key paths ("lastMessageCallInfo.missed"), not as the whole object, so
 * a spread kept the stored call info and added a dotted key beside it: a call
 * record that followed a call record showed the earlier call in the chat list.
 * Only the top-level objects a path reaches are copied; the stored row is not touched.
 */
function applyRoomModifications(obj: LocalRoom, mods: object): LocalRoom {
  const updated = { ...obj } as Record<string, unknown>;
  const copied = new Set<string>();
  for (const [keyPath, value] of Object.entries(mods)) {
    const head = keyPath.split(".", 1)[0];
    if (head !== keyPath && !copied.has(head)) {
      updated[head] = Dexie.deepClone(updated[head]);
      copied.add(head);
    }
    if (value === undefined) Dexie.delByKeyPath(updated, keyPath);
    else Dexie.setByKeyPath(updated, keyPath, value);
  }
  return updated as unknown as LocalRoom;
}

/** Delta change reported by observeRoomChanges */
export type RoomChange =
  | { type: "upsert"; room: LocalRoom }
  | { type: "delete"; roomId: string };

/** Rows written before system details were synced with the room list hold a
 *  system preview with no template, so the chat list showed the bare sender
 *  address. True when `update` carries those details for the same event. */
export function needsSystemPreviewRepair(
  prev: Pick<LocalRoom, "lastMessageType" | "lastMessageSystemMeta" | "lastMessageEventId">,
  update: { lastMessageEventId?: string; lastMessageSystemMeta?: LocalRoom["lastMessageSystemMeta"] },
): boolean {
  return prev.lastMessageType === MessageType.system
    && !prev.lastMessageSystemMeta
    && !!update.lastMessageSystemMeta
    && !!prev.lastMessageEventId
    && update.lastMessageEventId === prev.lastMessageEventId;
}

/** A room as the last sync has it, for bulkSyncRooms. */
export interface RoomSyncUpdate {
  id: string;
  name?: string;
  avatar?: string;
  isGroup?: boolean;
  members?: string[];
  membership?: "join" | "invite" | "leave";
  topic?: string;
  syncedAt?: number;
  updatedAt?: number;
  lastMessageTimestamp?: number;
  // Cross-device unread reconciliation: server-reported unread count.
  // If serverUnreadCount is 0 but local Dexie has >0, another device read them.
  serverUnreadCount?: number;
  // Full insert fields (only for genuinely new rooms)
  unreadCount?: number;
  hasMoreHistory?: boolean;
  lastReadInboundTs?: number;
  lastReadOutboundTs?: number;
  lastMessagePreview?: string;
  lastMessageSenderId?: string;
  lastMessageType?: MessageType;
  lastMessageEventId?: string;
  lastMessageLocalStatus?: LocalMessageStatus;
  lastMessageReaction?: LocalRoom["lastMessageReaction"];
  lastMessageCallInfo?: LocalRoom["lastMessageCallInfo"];
  lastMessageSystemMeta?: LocalRoom["lastMessageSystemMeta"];
  isDeleted?: boolean;
  deletedAt?: number | null;
  deleteReason?: "left" | "kicked" | "banned" | "removed" | null;
  historyVisibility?: string | null;
}

/** The room's date after `update`. It only moves forward, and never to a message
 *  the user has cleared away. */
function syncedMessageTimestamp(prev: LocalRoom, update: RoomSyncUpdate): number {
  const stored = prev.lastMessageTimestamp ?? 0;
  const ts = update.lastMessageTimestamp ?? 0;
  return prev.clearedAtTs && ts <= prev.clearedAtTs ? stored : Math.max(stored, ts);
}

/** What `update` changes in the stored row. Nothing for most rooms: the chat
 *  list asks this first, or it would store thousands of them again. */
export function roomSyncChanges(prev: LocalRoom, update: RoomSyncUpdate): string[] {
  const changes: string[] = [];
  const check = (what: string, isChanged: boolean) => { if (isChanged) changes.push(what); };
  check("name", update.name !== undefined && update.name !== prev.name);
  check("avatar", update.avatar !== undefined && update.avatar !== prev.avatar);
  check("membership", update.membership !== undefined && update.membership !== prev.membership);
  check("topic", update.topic !== undefined && update.topic !== (prev.topic ?? ""));
  check("visibility", update.historyVisibility !== undefined && update.historyVisibility !== (prev.historyVisibility ?? null));
  check("date", syncedMessageTimestamp(prev, update) > (prev.lastMessageTimestamp ?? 0)
    || (update.updatedAt ?? 0) > (prev.updatedAt ?? 0));
  // The server's count is the truth: EventWriter does not touch unreadCount.
  check("unread", update.serverUnreadCount !== undefined && update.serverUnreadCount !== (prev.unreadCount ?? 0));
  check("preview", needsSystemPreviewRepair(prev, update));
  check("deleted", !!prev.isDeleted);
  return changes;
}

const ROOMS_PER_READ = 500;

/** A change of one row, made from the row as it is then. Nothing = no change. */
type RoomPatch = (room: LocalRoom) => Partial<LocalRoom> | undefined;
interface PatchBatch {
  entries: Map<string, Array<{ patch: RoomPatch; changed: boolean }>>;
  stored: Promise<void>;
}

export class RoomRepository {
  /** The transaction of patchRoom() that still waits for its turn. */
  private openBatch: PatchBatch | null = null;

  constructor(private db: ChatDatabase) {}

  /**
   * IndexedDB runs the write transactions of a table one after another. A
   * catch-up after hours offline brings hundreds of unread counts, read marks
   * and history holes; one transaction each, they kept the messages of the chat
   * being opened waiting for up to ten seconds. So a change joins the
   * transaction that still waits for its turn. Writers that read or set the
   * same fields close it first (closeBatch): the order of the calls stays.
   *
   * @returns true when the row was changed; stored by then
   */
  private async patchRoom(roomId: string, patch: RoomPatch): Promise<boolean> {
    // Inside a transaction it is a part of that one: waiting for another would deadlock.
    const batch = Dexie.currentTransaction ? this.startBatch() : (this.openBatch ??= this.startBatch());
    const entry = { patch, changed: false };
    const entries = batch.entries.get(roomId);
    if (entries) entries.push(entry);
    else batch.entries.set(roomId, [entry]);
    await batch.stored;
    return entry.changed;
  }

  private startBatch(): PatchBatch {
    const batch: PatchBatch = { entries: new Map(), stored: Promise.resolve() };
    const close = () => { if (this.openBatch === batch) this.openBatch = null; };
    batch.stored = this.db.transaction("rw", this.db.rooms, async () => {
      await this.db.rooms.get(""); // answered when it is this transaction's turn
      close();
      const rooms = await this.db.rooms.bulkGet([...batch.entries.keys()]);
      await Promise.all(rooms.map(async (room) => {
        if (!room) return;
        const changes: Partial<LocalRoom> = {};
        for (const entry of batch.entries.get(room.id) ?? []) {
          const change = entry.patch({ ...room, ...changes });
          if (!change) continue;
          entry.changed = true;
          Object.assign(changes, change);
        }
        if (Object.keys(changes).length > 0) await this.db.rooms.update(room.id, changes);
      }));
    }).finally(close);
    return batch;
  }

  /** Changes asked for from here on are stored after what the caller writes now. */
  private closeBatch(): void {
    this.openBatch = null;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** Self-heal rooms with updatedAt=0 — use best available fallback timestamp.
   *  IMPORTANT: do NOT use syncedAt — it's Date.now() on every sync and inflates
   *  rooms without messages to the top of the sorted list. */
  private healUpdatedAt(rooms: LocalRoom[]): LocalRoom[] {
    for (const r of rooms) {
      if (!r.updatedAt) {
        r.updatedAt = r.lastMessageTimestamp || 1;
      }
    }
    return rooms;
  }

  /** Sort key: all rooms (joined + invited) sorted by effective timestamp.
   *  Falls back to updatedAt for rooms without messages (e.g. fresh invites
   *  where updatedAt = invite origin_server_ts). */
  private sortKey(r: LocalRoom): number {
    return r.lastMessageTimestamp || r.updatedAt || 0;
  }

  /** Get all joined rooms (UNSORTED), excluding tombstones.
   *  Caller (chat-store) is responsible for sorting. */
  async getJoinedRooms(): Promise<LocalRoom[]> {
    const rooms = await this.db.rooms
      .where("membership")
      .equals("join")
      .and(r => !r.isDeleted)
      .toArray();
    return this.healUpdatedAt(rooms);
  }

  /** Get invited rooms, excluding tombstones */
  async getInvitedRooms(): Promise<LocalRoom[]> {
    return this.db.rooms.where("membership").equals("invite")
      .and(r => !r.isDeleted)
      .toArray();
  }

  /** Get all active rooms (joined + invited, non-tombstoned). Returns UNSORTED.
   *  Caller (chat-store) is responsible for sorting.
   *
   *  Whole pages, sorted out here: a query with several values or a filter gets
   *  its rows one by one, each as a task of its own. Thousands of them ran beside
   *  the start of a large account for seconds, and until the last one no other
   *  transaction got its turn — no stored message could be read. */
  async getAllRooms(): Promise<LocalRoom[]> {
    const rooms = await this.db.transaction("r", this.db.rooms, async () => {
      const all: LocalRoom[] = [];
      for (let page: LocalRoom[], last = ""; ; last = page[page.length - 1].id) {
        page = await this.db.rooms.where("id").above(last).limit(ROOMS_PER_READ).toArray();
        all.push(...page.filter((r) => (r.membership === "join" || r.membership === "invite") && !r.isDeleted));
        if (page.length < ROOMS_PER_READ) return all;
      }
    });
    return this.healUpdatedAt(rooms);
  }

  /** Get a single room by ID */
  async getRoom(roomId: string): Promise<LocalRoom | undefined> {
    return this.db.rooms.get(roomId);
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  /** Upsert a single room */
  async upsertRoom(room: LocalRoom): Promise<void> {
    this.closeBatch();
    await this.db.rooms.put(room);
  }

  /** Bulk upsert rooms (after full sync) */
  async bulkUpsertRooms(rooms: LocalRoom[]): Promise<void> {
    this.closeBatch();
    await this.db.rooms.bulkPut(rooms);
  }

  /** Bulk-sync room metadata in a SINGLE Dexie transaction.
   *  - Existing rooms: update metadata only (preserve preview/unread/watermark fields)
   *  - Tombstoned rooms: revive + update metadata
   *  - New rooms: full insert with initial state
   *  One transaction = one liveQuery notification (instead of N). */
  async bulkSyncRooms(roomUpdates: RoomSyncUpdate[]): Promise<void> {
    if (roomUpdates.length === 0) return;

    this.closeBatch();
    await this.db.transaction("rw", this.db.rooms, async () => {
      const ids = roomUpdates.map((u) => u.id);
      const existing = await this.db.rooms.bulkGet(ids);
      const existingMap = new Map<string, LocalRoom>();
      for (const room of existing) {
        if (room) existingMap.set(room.id, room);
      }

      const toPut: LocalRoom[] = [];

      for (const update of roomUpdates) {
        const prev = existingMap.get(update.id);

        if (prev) {
          // ── Existing room: skip if nothing display-relevant changed ──
          const changes = roomSyncChanges(prev, update);
          if (changes.length === 0) continue;

          // ── Update metadata ──
          const patched: LocalRoom = { ...prev };

          if (update.name !== undefined) patched.name = update.name;
          if (update.avatar !== undefined) patched.avatar = update.avatar;
          if (update.isGroup !== undefined) patched.isGroup = update.isGroup;
          if (update.members !== undefined) patched.members = update.members;
          if (update.membership !== undefined) patched.membership = update.membership;
          if (update.topic !== undefined) patched.topic = update.topic;
          if (update.syncedAt !== undefined) patched.syncedAt = update.syncedAt;
          if (update.historyVisibility !== undefined) patched.historyVisibility = update.historyVisibility;

          // Monotonically advance timestamps
          if (update.updatedAt !== undefined) {
            patched.updatedAt = Math.max(prev.updatedAt ?? 0, update.updatedAt);
          }
          if (update.lastMessageTimestamp !== undefined) {
            patched.lastMessageTimestamp = syncedMessageTimestamp(prev, update);
          }

          if (changes.includes("preview")) {
            patched.lastMessageSystemMeta = update.lastMessageSystemMeta;
            if (!prev.lastMessageCallInfo && update.lastMessageCallInfo) {
              patched.lastMessageCallInfo = update.lastMessageCallInfo;
            }
          }

          // Revive tombstoned rooms
          if (prev.isDeleted) {
            patched.isDeleted = false;
            patched.deletedAt = null;
            patched.deleteReason = null;
          }

          // Matrix SDK is the single source of truth for unread counts.
          // Always overwrite local count with server value.
          if (changes.includes("unread")) {
            patched.unreadCount = update.serverUnreadCount!;
            // When server says 0, advance watermark so local state stays consistent
            if (update.serverUnreadCount === 0) {
              const latestTs = prev.lastMessageTimestamp ?? prev.updatedAt ?? 0;
              if (latestTs > (prev.lastReadInboundTs ?? 0)) {
                patched.lastReadInboundTs = latestTs;
              }
            }
          }

          toPut.push(patched);
        } else {
          // ── New room: full insert with defaults ──
          const newRoom: LocalRoom = {
            id: update.id,
            name: update.name ?? "",
            avatar: update.avatar,
            isGroup: update.isGroup ?? false,
            members: update.members ?? [],
            membership: update.membership ?? "join",
            unreadCount: update.unreadCount ?? 0,
            updatedAt: update.updatedAt ?? Date.now(),
            hasMoreHistory: update.hasMoreHistory ?? true,
            lastReadInboundTs: update.lastReadInboundTs ?? 0,
            lastReadOutboundTs: update.lastReadOutboundTs ?? 0,
            topic: update.topic,
            syncedAt: update.syncedAt ?? Date.now(),
            isDeleted: update.isDeleted ?? false,
            deletedAt: update.deletedAt ?? null,
            deleteReason: update.deleteReason ?? null,
            // Preview fields — only set for new rooms
            lastMessagePreview: update.lastMessagePreview,
            lastMessageTimestamp: update.lastMessageTimestamp,
            lastMessageSenderId: update.lastMessageSenderId,
            lastMessageType: update.lastMessageType,
            lastMessageEventId: update.lastMessageEventId,
            lastMessageLocalStatus: update.lastMessageLocalStatus,
            lastMessageDecryptionStatus: undefined,
            lastMessageReaction: update.lastMessageReaction ?? null,
            lastMessageCallInfo: update.lastMessageCallInfo,
            lastMessageSystemMeta: update.lastMessageSystemMeta,
            historyVisibility: update.historyVisibility ?? null,
          };
          toPut.push(newRoom);
        }
      }

      await this.db.rooms.bulkPut(toPut);
    });
  }

  /** Update specific fields on a room */
  async updateRoom(
    roomId: string,
    changes: Partial<LocalRoom>,
  ): Promise<void> {
    await this.db.rooms.update(roomId, changes);
  }

  /** Keep the chat-list preview transport status in sync with the room's last
   *  outbound message (WEE-64). Writes `lastMessageLocalStatus` ONLY when
   *  `messageTimestamp` still matches the room's current `lastMessageTimestamp`
   *  — i.e. the given message is still the one rendered in the preview. A newer
   *  message (ours or the peer's) advances `lastMessageTimestamp`, so a stale
   *  failed/retried send must never overwrite the badge of a later message.
   *
   *  Mirrors the SyncEngine success path which stamps `lastMessageLocalStatus:
   *  "synced"`; used by the failure path (→ "failed") and the retry path
   *  (→ "pending") so the sidebar matches the open chat. */
  async syncLastMessageLocalStatus(
    roomId: string,
    messageTimestamp: number,
    status: LocalMessageStatus,
  ): Promise<void> {
    const room = await this.db.rooms.get(roomId);
    if (!room) return;
    if (room.lastMessageTimestamp !== messageTimestamp) return;
    await this.db.rooms.update(roomId, { lastMessageLocalStatus: status });
  }

  /** Update the last message preview for a room.
   *  Monotonic: skips the update if the existing preview is already newer,
   *  preventing stale server data from overwriting fresher local-first writes.
   *
   *  `force` bypasses the monotonic guard — required by redaction rollback,
   *  which intentionally points the preview back to an older message after
   *  the current `lastMessage` has been soft-deleted (WEE-43). */
  async updateLastMessage(
    roomId: string,
    preview: string,
    timestamp: number,
    senderId: string,
    type?: MessageType,
    eventId?: string,
    callInfo?: { callType: "voice" | "video"; missed: boolean; duration?: number },
    systemMeta?: { template: string; senderAddr: string; targetAddr?: string; extra?: Record<string, string> },
    force = false,
  ): Promise<void> {
    // Monotonic guard — never roll back to an older preview.
    //
    // WEE-44 escape hatch: when the existing row is an OPTIMISTIC push preview
    // (no lastMessageEventId, or eventId matches the one we're now writing),
    // we MUST allow the overwrite even if the existing `lastMessageTimestamp`
    // looks "newer". The push handler stamps `Date.now()` which routinely
    // beats `origin_server_ts` by 100–800 ms due to network latency, so a
    // strict `timestamp < existing.lastMessageTimestamp` check would leave
    // the room previewed as "New message" forever.
    const existing = await this.db.rooms.get(roomId);
    const isReplacingOwnPlaceholder =
      eventId !== undefined &&
      (existing?.lastMessageEventId === undefined || existing?.lastMessageEventId === eventId);
    if (
      !force &&
      !isReplacingOwnPlaceholder &&
      existing?.lastMessageTimestamp &&
      timestamp < existing.lastMessageTimestamp
    ) {
      return;
    }
    // Clear-history guard — never show preview for messages before the clear marker
    if (existing?.clearedAtTs && timestamp <= existing.clearedAtTs) {
      return;
    }

    const changes: Partial<import("./schema").LocalRoom> = {
      lastMessagePreview: preview.slice(0, 200),
      lastMessageTimestamp: timestamp,
      lastMessageSenderId: senderId,
      lastMessageType: type,
      updatedAt: Math.max(timestamp, existing?.updatedAt ?? 0),
      lastMessageDecryptionStatus: undefined,
      lastMessageCallInfo: callInfo ?? undefined,
      lastMessageSystemMeta: systemMeta ?? undefined,
    };
    if (eventId !== undefined) {
      changes.lastMessageEventId = eventId;
    }
    // A new last message clears the old reaction (no double DB write). The same
    // event written again — opening the chat re-writes it from history — keeps it.
    if (eventId === undefined || existing?.lastMessageEventId !== eventId) {
      changes.lastMessageReaction = null;
    }
    const updated = await this.db.rooms.update(roomId, changes);
    if (updated === 0 && existing) {
      await this.db.rooms.update(roomId, changes);
    }
  }

  /** Clear all lastMessage* metadata for a room (WEE-43).
   *  Used when every message in the room has been redacted/soft-deleted —
   *  the sidebar should fall back to the "no messages yet" hint instead of
   *  preserving a stale eventId/preview that points at a deleted message. */
  async clearLastMessage(roomId: string): Promise<void> {
    await this.db.rooms.where("id").equals(roomId).modify((room) => {
      delete room.lastMessagePreview;
      delete room.lastMessageTimestamp;
      delete room.lastMessageSenderId;
      delete room.lastMessageType;
      delete room.lastMessageEventId;
      delete room.lastMessageLocalStatus;
      delete room.lastMessageDecryptionStatus;
      delete room.lastMessageCallInfo;
      delete room.lastMessageSystemMeta;
      room.lastMessageReaction = null;
    });
  }

  /** Mark the room's last-message preview as deleted (Telegram-style) — keeps
   *  the slot (eventId/timestamp/sender) but shows "🚫 Message deleted" instead
   *  of blanking it. The sentinel is recognised by the chat-list getPreview()
   *  which renders the localised "Сообщение удалено". Used on redaction of the
   *  current last message. */
  async markLastMessageDeleted(roomId: string): Promise<void> {
    await this.db.rooms.where("id").equals(roomId).modify((room) => {
      // getPreview() matches this sentinel by content before any type logic,
      // so lastMessageType is left untouched.
      room.lastMessagePreview = "🚫 Message deleted";
      delete room.lastMessageDecryptionStatus;
      delete room.lastMessageCallInfo;
      delete room.lastMessageSystemMeta;
      room.lastMessageReaction = null;
    });
  }

  /** Update reaction on the last message (does NOT touch updatedAt) */
  async updateLastMessageReaction(
    roomId: string,
    reaction: import("./schema").LocalRoom["lastMessageReaction"],
  ): Promise<void> {
    await this.db.rooms.update(roomId, { lastMessageReaction: reaction });
  }

  /** Set unread count */
  async setUnreadCount(roomId: string, count: number): Promise<void> {
    await this.patchRoom(roomId, () => ({ unreadCount: count }));
  }

  /** Recalculate unreadCount from watermarks + actual messages in Dexie.
   *  Self-healing: fixes drift caused by races, stale reconciliation, etc.
   *  Only corrects if the computed count differs from the stored count.
   *
   *  WARNING: Not safe to call during active message ingestion — the read+count+write
   *  sequence is not atomic. Call only at quiescent points (app resume, after init).
   *  @param countFn — matches MessageRepository.countInboundAfter signature */
  async recalculateUnreadCount(
    roomId: string,
    myAddress: string,
    countFn: (roomId: string, afterTs: number, excludeSenderId: string, clearedAtTs?: number) => Promise<number>,
  ): Promise<void> {
    const room = await this.getRoom(roomId);
    if (!room) return;

    const watermark = room.lastReadInboundTs ?? 0;
    const computed = await countFn(roomId, watermark, myAddress, room.clearedAtTs);

    if (computed !== room.unreadCount) {
      await this.db.rooms.update(roomId, { unreadCount: computed });
    }
  }

  /** Recalculate unreadCount for all joined rooms. */
  async recalculateAllUnreadCounts(
    myAddress: string,
    countFn: (roomId: string, afterTs: number, excludeSenderId: string, clearedAtTs?: number) => Promise<number>,
  ): Promise<number> {
    const rooms = await this.getAllRooms();
    let corrected = 0;
    for (const room of rooms) {
      const watermark = room.lastReadInboundTs ?? 0;
      const computed = await countFn(room.id, watermark, myAddress, room.clearedAtTs);

      if (computed !== room.unreadCount) {
        await this.db.rooms.update(room.id, { unreadCount: computed });
        corrected++;
      }
    }
    return corrected;
  }

  /** Update outbound read watermark (other party read our messages up to this timestamp) */
  async updateOutboundWatermark(roomId: string, timestamp: number): Promise<void> {
    // Watermark only moves forward (monotonic)
    await this.patchRoom(roomId, (room) =>
      timestamp > (room.lastReadOutboundTs ?? 0) ? { lastReadOutboundTs: timestamp } : undefined);
  }

  /** Update inbound read watermark + clear unread (we read messages up to this timestamp).
   *  Read and written in one transaction, so a concurrent unread increment is not lost.
   *  @returns true if the watermark moved forward (or unread was cleared for a new ts). */
  markAsRead(roomId: string, timestamp: number): Promise<boolean> {
    return this.patchRoom(roomId, (room) =>
      timestamp > (room.lastReadInboundTs ?? 0) ? { lastReadInboundTs: timestamp, unreadCount: 0 } : undefined);
  }

  /** Update pagination token for a room */
  async setPaginationToken(
    roomId: string,
    token: string | undefined,
    hasMore: boolean,
  ): Promise<void> {
    await this.db.rooms.update(roomId, {
      paginationToken: token,
      hasMoreHistory: hasMore,
    });
  }

  /** Mark a hole in the room's stored history, or clear it (null). A new
   *  mark replaces the token (the newest hole is paged first) but keeps the
   *  earliest `gapBeforeTs` / `gapAnchorTs`: paging back from the newest hole
   *  down to the history stored before the earliest one closes both. No-op
   *  for rooms not in Dexie yet. */
  async setGap(
    roomId: string,
    gapToken: string | null,
    bounds: { beforeTs?: number; anchorTs?: number } = {},
  ): Promise<void> {
    await this.patchRoom(roomId, (room) => {
      if (!gapToken) return { gapToken: null, gapBeforeTs: undefined, gapAnchorTs: undefined };
      const earliest = (prev: number | undefined, next: number | undefined) => {
        const known = [room.gapToken ? prev : undefined, next].filter((n): n is number => typeof n === "number");
        return known.length > 0 ? Math.min(...known) : undefined;
      };
      return {
        gapToken,
        gapBeforeTs: earliest(room.gapBeforeTs, bounds.beforeTs),
        gapAnchorTs: earliest(room.gapAnchorTs, bounds.anchorTs),
      };
    });
  }

  /** Mark a hole unless one is marked: that may be a newer one, of a sync that
   *  came meanwhile. Returns false when nothing was marked. */
  async markFirstGap(
    roomId: string,
    gapToken: string,
    bounds: { beforeTs: number; anchorTs: number | undefined },
  ): Promise<boolean> {
    this.closeBatch();
    return this.db.transaction("rw", this.db.rooms, async () => {
      const room = await this.db.rooms.get(roomId);
      if (!room || room.gapToken) return false;
      await this.db.rooms.update(roomId, { gapToken, gapBeforeTs: bounds.beforeTs, gapAnchorTs: bounds.anchorTs });
      return true;
    });
  }

  /** Move the hole's token from `expected` to `next` (null = closed) — only
   *  if nobody marked a newer hole meanwhile. Returns false when it did not. */
  async advanceGap(roomId: string, expected: string, next: string | null): Promise<boolean> {
    this.closeBatch();
    return this.db.transaction("rw", this.db.rooms, async () => {
      const room = await this.db.rooms.get(roomId);
      if (!room || room.gapToken !== expected) return false;
      await this.db.rooms.update(roomId, next
        ? { gapToken: next }
        : { gapToken: null, gapBeforeTs: undefined, gapAnchorTs: undefined });
      return true;
    });
  }

  /** Mark room as synced */
  async markSynced(roomId: string): Promise<void> {
    await this.db.rooms.update(roomId, { syncedAt: Date.now() });
  }

  /** Remove a room (leave/kick) — physical delete */
  async removeRoom(roomId: string): Promise<void> {
    await this.db.transaction("rw", [this.db.rooms, this.db.messages], async () => {
      await this.db.rooms.delete(roomId);
      await this.db.messages.where("[roomId+timestamp]")
        .between([roomId, -Infinity], [roomId, Infinity])
        .delete();
    });
  }

  /** Bulk-remove rooms and their messages in a single transaction */
  async bulkRemoveRooms(roomIds: string[]): Promise<void> {
    if (roomIds.length === 0) return;
    await this.db.transaction("rw", [this.db.rooms, this.db.messages], async () => {
      for (const id of roomIds) {
        await this.db.messages.where("[roomId+timestamp]")
          .between([id, -Infinity], [id, Infinity])
          .delete();
      }
      await this.db.rooms.bulkDelete(roomIds);
    });
  }

  /** Bulk soft-delete (tombstone) rooms in a single transaction.
   *  WEE-61: the background cleanup path uses this instead of `bulkRemoveRooms`
   *  so a false-positive orphan never destroys data — messages are preserved,
   *  the room is hidden from UI, revived on the next sync upsert, and physically
   *  GC'd only after the tombstone TTL (`garbageCollectTombstones`, 30 days). */
  async bulkTombstoneRooms(
    roomIds: string[],
    reason: "left" | "kicked" | "banned" | "removed" = "removed",
  ): Promise<void> {
    if (roomIds.length === 0) return;
    const now = Date.now();
    await this.db.transaction("rw", [this.db.rooms], async () => {
      for (const id of roomIds) {
        await this.db.rooms.update(id, {
          isDeleted: true,
          deletedAt: now,
          deleteReason: reason,
          membership: "leave" as const,
        });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Optimistic update from push notification
  // ---------------------------------------------------------------------------

  /**
   * Instantly update a room's preview and unread count from a push notification
   * payload. Called BEFORE Matrix /sync completes, so the user sees fresh data
   * in the room list immediately after tapping a push.
   *
   * SAFETY GUARANTEES:
   * - Monotonic: skips if room already has a newer lastMessageTimestamp.
   *   This means when EventWriter processes the real /sync response later,
   *   it will call updateLastMessage() which has its own monotonic guard —
   *   if the push timestamp equals the real event's timestamp, the sync
   *   write is a no-op (same data). If the real event has a newer timestamp,
   *   it overwrites our optimistic preview (correct behavior).
   * - No transaction conflicts: this is a simple Dexie.update() — it writes
   *   directly to IndexedDB without touching messages table.
   * - Soft fields only: only updates preview/unread/timestamp, never touches
   *   structural fields (membership, members, pagination).
   * - No-op for unknown rooms: if the room doesn't exist in Dexie yet
   *   (first message from a new contact), we skip — EventWriter.ensureRoomExists()
   *   will create it when /sync arrives.
   */
  async optimisticUpdateFromPush(
    roomId: string,
    previewText: string,
    timestamp: number,
    senderId?: string,
    messageType?: MessageType,
    eventId?: string,
  ): Promise<boolean> {
    this.closeBatch();
    const existing = await this.db.rooms.get(roomId);
    if (!existing) return false; // room not in Dexie yet — let /sync handle it
    if (existing.isDeleted) return false; // tombstoned — don't revive from push

    // Monotonic guard — never roll back to an older preview
    if (existing.lastMessageTimestamp && timestamp <= existing.lastMessageTimestamp) {
      // Timestamp not newer — but still bump unread if it looks like a new message
      // (push can arrive for a message with same-second timestamp as the last one)
      if (timestamp === existing.lastMessageTimestamp) return false;
      return false;
    }

    // Clear-history guard — don't show preview for messages before clear marker
    if (existing.clearedAtTs && timestamp <= existing.clearedAtTs) return false;

    const changes: Partial<LocalRoom> = {
      lastMessagePreview: previewText.slice(0, 200),
      lastMessageTimestamp: timestamp,
      updatedAt: Math.max(timestamp, existing.updatedAt ?? 0),
      // Increment unread — atomic update prevents races with concurrent writes.
      // When EventWriter processes the same message later, it checks "inserted"
      // vs "duplicate" — if the message was already written by /sync before
      // this push handler ran, this code won't execute (monotonic guard above).
      unreadCount: (existing.unreadCount ?? 0) + 1,
    };

    // The placeholder replaces the previous last message: drop what belonged to
    // it, or the row reads as that message (its call preview, its reaction)
    // until /sync delivers the real event.
    changes.lastMessageReaction = null;
    changes.lastMessageCallInfo = undefined;
    changes.lastMessageSystemMeta = undefined;
    changes.lastMessageDecryptionStatus = undefined;
    changes.lastMessageType = messageType ?? MessageType.text;
    if (senderId) changes.lastMessageSenderId = senderId;
    // WEE-44 / forta-bugs#785 follow-up: stamp the pushed event_id so that
    // when /sync later delivers the real event, updateLastMessage() can
    // recognize "same event — replace my optimistic placeholder" and bypass
    // the strict monotonic timestamp guard. Without this, the push's
    // Date.now() routinely beats the event's `origin_server_ts` by ~100–800ms
    // (network latency) and the "New message" placeholder is never replaced
    // by the decrypted body.
    if (eventId) changes.lastMessageEventId = eventId;

    await this.db.rooms.update(roomId, changes);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Tombstone (soft-delete for cross-device sync)
  // ---------------------------------------------------------------------------

  /** Soft-delete a room: mark as tombstone so it's hidden from UI but remains
   *  in Dexie for sync purposes. Cross-device sync relies on this — when Device B
   *  receives a membership=leave event, it tombstones the room instead of hard-deleting. */
  async tombstoneRoom(
    roomId: string,
    reason: "left" | "kicked" | "banned" | "removed",
  ): Promise<void> {
    const updated = await this.db.rooms.update(roomId, {
      isDeleted: true,
      deletedAt: Date.now(),
      deleteReason: reason,
      membership: "leave" as const,
    });
    // Room may not exist in Dexie yet (e.g. never synced to this device)
    if (updated === 0) {
      console.warn(`[RoomRepo] tombstoneRoom: room ${roomId} not found in Dexie`);
    }
  }

  /** Clear chat history: set clearedAtTs marker and reset preview/pagination.
   *  Uses null (not undefined) because Dexie.update() silently ignores undefined values. */
  async clearHistory(roomId: string, clearedAtTs: number): Promise<void> {
    this.closeBatch();
    await this.db.rooms.update(roomId, {
      clearedAtTs,
      lastMessagePreview: null as unknown as undefined,
      lastMessageTimestamp: null as unknown as undefined,
      lastMessageSenderId: null as unknown as undefined,
      lastMessageType: null as unknown as undefined,
      lastMessageEventId: null as unknown as undefined,
      lastMessageReaction: null,
      lastMessageLocalStatus: null as unknown as undefined,
      lastMessageDecryptionStatus: null as unknown as undefined,
      lastMessageCallInfo: null as unknown as undefined,
      lastMessageSystemMeta: null as unknown as undefined,
      unreadCount: 0,
      paginationToken: null as unknown as undefined,
      hasMoreHistory: false,
      gapToken: null,
    });
  }

  /** Get clearedAtTs for a room */
  async getClearedAtTs(roomId: string): Promise<number | undefined> {
    const room = await this.db.rooms.get(roomId);
    return room?.clearedAtTs;
  }

  /** Revive a tombstoned room (e.g. user re-joined the room) */
  async reviveRoom(roomId: string): Promise<void> {
    await this.db.rooms.update(roomId, {
      isDeleted: false,
      deletedAt: null,
      deleteReason: null,
    });
  }

  /** Check if a room is tombstoned */
  async isTombstoned(roomId: string): Promise<boolean> {
    const room = await this.db.rooms.get(roomId);
    return room?.isDeleted === true;
  }

  /** Garbage-collect tombstoned rooms older than ttlMs (default 30 days).
   *  Physically removes the room and all its messages from Dexie. */
  async garbageCollectTombstones(ttlMs: number = 30 * 24 * 60 * 60 * 1000): Promise<number> {
    const cutoff = Date.now() - ttlMs;
    const staleRooms = await this.db.rooms
      .where("isDeleted")
      .equals(1) // Dexie stores booleans as 0/1 in indexes
      .and(r => r.deletedAt !== null && r.deletedAt < cutoff)
      .toArray();

    if (staleRooms.length === 0) return 0;

    await this.db.transaction("rw", [this.db.rooms, this.db.messages], async () => {
      for (const room of staleRooms) {
        await this.db.messages.where("[roomId+timestamp]")
          .between([room.id, -Infinity], [room.id, Infinity])
          .delete();
        await this.db.rooms.delete(room.id);
      }
    });

    console.log(`[RoomRepo] GC: cleaned ${staleRooms.length} tombstoned rooms`);
    return staleRooms.length;
  }

  // ---------------------------------------------------------------------------
  // Reactive observation (delta-based)
  // ---------------------------------------------------------------------------

  /**
   * Subscribe to room table changes via Dexie hooks.
   * Changes are micro-batched: multiple writes in the same tick are delivered
   * as a single callback invocation.
   * Returns an unsubscribe function.
   */
  observeRoomChanges(callback: (changes: RoomChange[]) => void): () => void {
    let buffer: RoomChange[] = [];
    let flushScheduled = false;

    const scheduleFlush = () => {
      if (flushScheduled) return;
      flushScheduled = true;
      queueMicrotask(() => {
        flushScheduled = false;
        if (buffer.length === 0) return;
        const batch = buffer;
        buffer = [];
        callback(batch);
      });
    };

    const onCreating = function (this: any, primKey: string, obj: LocalRoom) {
      buffer.push({ type: "upsert", room: { ...obj } });
      scheduleFlush();
    };

    const onUpdating = function (this: any, mods: object, primKey: string, obj: LocalRoom) {
      buffer.push({ type: "upsert", room: applyRoomModifications(obj, mods) });
      scheduleFlush();
    };

    const onDeleting = function (this: any, primKey: string, obj: LocalRoom) {
      buffer.push({ type: "delete", roomId: primKey });
      scheduleFlush();
    };

    this.db.rooms.hook("creating", onCreating);
    this.db.rooms.hook("updating", onUpdating);
    this.db.rooms.hook("deleting", onDeleting);

    return () => {
      this.db.rooms.hook("creating").unsubscribe(onCreating);
      this.db.rooms.hook("updating").unsubscribe(onUpdating);
      this.db.rooms.hook("deleting").unsubscribe(onDeleting);
      buffer = [];
    };
  }
}
