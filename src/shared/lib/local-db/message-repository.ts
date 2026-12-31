import Dexie from "dexie";
import { matrixIdToAddress } from "@/entities/chat/lib/chat-helpers";
import { matrixSenderId } from "@/shared/lib/matrix/event-sender";
import type { ChatDatabase, LocalMessage, LocalMessageStatus } from "./schema";
import { MessageType } from "@/entities/chat/model/types";
import type { ReplyTo } from "@/entities/chat/model/types";
import {
  compareLocalMessagesTimelineAsc,
  localMessageTimelineId,
  sortLocalMessagesTimelineAsc,
} from "./timeline-sort";

/** A LocalMessage URL is "optimistic-only" when it cannot survive a page
 *  reload — blob:/data: URLs are bound to the document lifetime and
 *  become invalid the moment the user refreshes. Empty/undefined also
 *  qualifies: there's nothing to preserve. */
function isOptimisticOnlyFileUrl(url: string | undefined | null): boolean {
  if (!url) return true;
  return url.startsWith("blob:") || url.startsWith("data:");
}

/** A server-issued media URL — survives reload, can be re-resolved across
 *  sessions. mxc:// is the canonical Matrix shape; http(s):// is the
 *  already-resolved form returned by mxcUrlToHttp for clients that want
 *  to skip the resolve step. Note: localhost http URLs are technically
 *  matched here too, but they never reach this code path — sync-engine
 *  resolves against the homeserver's baseUrl, and only the blob-guard in
 *  downloadAndDecrypt would block a localhost URL upstream. */
function isServerFileUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  return (
    url.startsWith("mxc://") ||
    url.startsWith("http://") ||
    url.startsWith("https://")
  );
}

/** Decide whether an incoming /sync echo should replace the locally-stored
 *  fileInfo. Replacement only happens when:
 *   1. the incoming event actually carries fileInfo with a server URL, and
 *   2. the local copy is missing fileInfo entirely OR still has the
 *      optimistic blob:/data: URL written by createLocal — i.e. the
 *      upload pipeline never wrote a real URL back, typically because
 *      the /sync echo won the race against confirmMediaSent.
 *  Returns the fileInfo to use, or `undefined` to leave the existing
 *  copy untouched. */
function healFileInfoFromEcho(
  existing: LocalMessage["fileInfo"],
  incoming: LocalMessage["fileInfo"],
): LocalMessage["fileInfo"] | undefined {
  if (!incoming || !isServerFileUrl(incoming.url)) return undefined;
  if (!isOptimisticOnlyFileUrl(existing?.url)) return undefined;
  return incoming;
}

/** Repair a row stuck as "[encrypted]" from a later write of the same event.
 *  Older bulk writes (room load / scrollback / prefetch) stored such rows
 *  without ciphertext, and the duplicate-eventId skip meant no later write
 *  could ever fix them. Now a write that carries the plaintext replaces the
 *  placeholder (with its content-derived fields — decryption can change the
 *  type, e.g. transfers), and one that carries the ciphertext fills a missing
 *  `encryptedBody` so recovery sweeps and manual retry can find it.
 *  Returns the patch to apply, or null to leave the row untouched. */
function encryptedRepairPatch(existing: LocalMessage, incoming: LocalMessage): Partial<LocalMessage> | null {
  if (existing.content !== "[encrypted]" || existing.softDeleted || existing.deleted) return null;
  if (incoming.content !== "[encrypted]") {
    if (incoming.deleted || incoming.softDeleted) return null;
    return {
      content: incoming.content,
      type: incoming.type,
      fileInfo: incoming.fileInfo,
      replyTo: incoming.replyTo,
      forwardedFrom: incoming.forwardedFrom,
      callInfo: incoming.callInfo,
      pollInfo: incoming.pollInfo,
      transferInfo: incoming.transferInfo,
      callLinkInfo: incoming.callLinkInfo,
      linkPreview: existing.linkPreview ?? incoming.linkPreview,
      systemMeta: incoming.systemMeta,
      decryptionStatus: "ok",
      encryptedBody: undefined,
    };
  }
  if (!existing.encryptedBody && incoming.encryptedBody) {
    return { encryptedBody: incoming.encryptedBody, decryptionStatus: "pending" };
  }
  return null;
}

/** Mark a stored call record missed when a later write of the same hangup knows more.
 *  Whether a cancelled call was missed depends on its invite being in view
 *  (`entities/chat/lib/call-outcome.ts`); live sync keeps 4 events per room, so a hangup
 *  after a gap is first stored as not missed, and the history load that sees the invite
 *  rewrites the same event. Only false → true: a write that sees the invite sees every
 *  answer after it, so a later "not missed" never knows more than the row.
 *  Returns the patch to apply, or null to leave the row untouched. */
function missedCallRepairPatch(existing: LocalMessage, incoming: LocalMessage): Partial<LocalMessage> | null {
  if (!existing.callInfo || existing.callInfo.missed || !incoming.callInfo?.missed) return null;
  return {
    callInfo: { ...existing.callInfo, missed: true },
    systemMeta: incoming.systemMeta ?? existing.systemMeta,
  };
}

/** Backfill the full author only from another copy of this exact event and room. */
function serverRepairPatch(existing: LocalMessage, incoming: LocalMessage): Partial<LocalMessage> | null {
  if (existing.roomId !== incoming.roomId || (existing.eventId && existing.eventId !== incoming.eventId)) return null;
  const repair = encryptedRepairPatch(existing, incoming) ?? missedCallRepairPatch(existing, incoming);
  if (!existing.senderMatrixId && incoming.senderMatrixId &&
      (existing.eventId || (existing.clientId === incoming.clientId && existing.senderId === incoming.senderId))) {
    return { ...repair, senderMatrixId: incoming.senderMatrixId };
  }
  return repair;
}

type EchoIdentity = Pick<LocalMessage, "roomId" | "eventId" | "clientId" | "senderId" | "senderMatrixId">;

function matchesEcho(existing: LocalMessage, incoming: EchoIdentity): boolean {
  return existing.roomId === incoming.roomId && existing.clientId === incoming.clientId &&
    (!existing.eventId || existing.eventId === incoming.eventId) && existing.senderId === incoming.senderId &&
    (!existing.senderMatrixId || !incoming.senderMatrixId || existing.senderMatrixId === incoming.senderMatrixId);
}

/** Unmatched device transactions must not share the key used for this device's send/confirm operations. */
function serverRow(message: LocalMessage): LocalMessage {
  if (!message.senderMatrixId || !message.eventId) return message;
  const clientId = `srv_${message.eventId}`;
  return message.clientId === clientId ? message : { ...message, clientId };
}

/** Order-insensitive equality of two reaction maps (users compared as sets;
 *  emojis with a zero count ignored). */
export function reactionsEqual(a: LocalMessage["reactions"], b: LocalMessage["reactions"]): boolean {
  const live = (m: LocalMessage["reactions"]) => Object.entries(m ?? {}).filter(([, r]) => (r?.count ?? 0) > 0);
  const ea = live(a);
  const eb = new Map(live(b));
  if (ea.length !== eb.size) return false;
  for (const [emoji, x] of ea) {
    const y = eb.get(emoji);
    if (!y || x.count !== y.count || (x.myEventId ?? null) !== (y.myEventId ?? null)) return false;
    if (x.users.length !== y.users.length) return false;
    const users = new Set(y.users);
    if (!x.users.every((u) => users.has(u))) return false;
  }
  return true;
}

/** A local-only phantom: a pending message the user deleted before it ever
 *  reached the server. It has no `eventId` (never synced) and is deleted
 *  locally, so it must vanish from the timeline without a placeholder — there
 *  is no peer-side redaction to surface (WEE-66 #864, WEE-81). Server-redacted
 *  messages (real `eventId` + softDeleted/deleted) are NOT phantoms and stay
 *  visible as the «Сообщение удалено» placeholder — redaction is a Matrix
 *  protocol event that reaches every participant, so it can't be hidden.
 *  `eventId == null` is the loose check on purpose: it covers both `null`
 *  (createLocal) and a missing field on older rows. */
function isLocalOnlyPhantom(m: LocalMessage): boolean {
  return m.eventId == null && (!!m.softDeleted || !!m.deleted);
}

export class MessageRepository {
  /** Set by SyncEngine: the server has a message that was deleted or edited here
   *  before it was confirmed. Called inside the writing transaction. */
  onLateEcho?: (clientId: string) => void;

  constructor(private db: ChatDatabase, private owner?: { address: string; getMatrixId: () => string | null }) {}

  private localSender(address: string): string | undefined {
    if (!this.owner || address !== this.owner.address) return;
    const sender = matrixSenderId(this.owner.getMatrixId());
    return sender && matrixIdToAddress(sender) === address ? sender : undefined;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** Load messages for a room (paginated, chronological order).
   *  Returns up to `limit` messages with timestamp < `beforeTimestamp`.
   *
   *  WEE-81 narrows WEE-66's deletion filter: a server-redacted message
   *  (softDeleted/deleted with a real `eventId`) is KEPT so the bubble renders
   *  the «Сообщение удалено» placeholder — redaction reaches every participant,
   *  so the deletion can't be hidden. The ONLY row dropped is the local-only
   *  phantom (`eventId == null` + deleted): a pending message the user deleted
   *  before it was ever sent, which leaves no trace for the peer either
   *  (WEE-66 #864). Deletions are rare, so the post-index `.filter()` reads
   *  only marginally more rows than `limit`. */
  async getMessages(
    roomId: string,
    limit = 50,
    beforeTimestamp?: number,
    clearedAtTs?: number,
  ): Promise<LocalMessage[]> {
    const upper = beforeTimestamp ?? Dexie.maxKey;
    const lower = clearedAtTs ?? Dexie.minKey;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, upper], !clearedAtTs, !beforeTimestamp)
      .reverse()
      .filter((m) => !isLocalOnlyPhantom(m))
      .limit(limit)
      .toArray();

    return sortLocalMessagesTimelineAsc(msgs);
  }

  /** The room's oldest stored message that the server knows (has an
   *  eventId), after the clear-history cutoff. Scroll-up pages back from it. */
  async getOldestServerMessage(roomId: string, clearedAtTs?: number): Promise<LocalMessage | undefined> {
    return this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, clearedAtTs ?? Dexie.minKey], [roomId, Dexie.maxKey], !clearedAtTs, true)
      .filter((m) => !!m.eventId && m.eventId.startsWith("$"))
      .first();
  }

  /** Get a single message by server eventId */
  async getByEventId(eventId: string): Promise<LocalMessage | undefined> {
    return this.db.messages.where("eventId").equals(eventId).first();
  }

  /** Get multiple messages by server eventIds (single query) */
  async getByEventIds(eventIds: string[]): Promise<LocalMessage[]> {
    if (eventIds.length === 0) return [];
    return this.db.messages.where("eventId").anyOf(eventIds).toArray();
  }

  /** Get a single message by clientId */
  async getByClientId(clientId: string): Promise<LocalMessage | undefined> {
    return this.db.messages.where("clientId").equals(clientId).first();
  }

  /** Get pending/failed messages for a room */
  async getPendingMessages(roomId: string): Promise<LocalMessage[]> {
    const pending = await this.db.messages
      .where("[roomId+status]")
      .anyOf([
        [roomId, "pending"],
        [roomId, "syncing"],
        [roomId, "failed"],
      ])
      .toArray();
    return sortLocalMessagesTimelineAsc(pending);
  }

  /** Get the last non-deleted message in a room (for preview after deletion) */
  async getLastNonDeleted(roomId: string, clearedAtTs?: number): Promise<LocalMessage | undefined> {
    const lower = clearedAtTs ?? Dexie.minKey;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, Dexie.maxKey], !clearedAtTs, true)
      .reverse()
      .filter((m) => !m.softDeleted && !m.deleted)
      .limit(1)
      .toArray();
    return msgs[0];
  }

  // ---------------------------------------------------------------------------
  // Writes (local-first)
  // ---------------------------------------------------------------------------

  /** Create a new message locally (pending sync).
   *  Atomically updates room preview so sidebar reflects the sent message instantly. */
  async createLocal(params: {
    /** Only for a message that must not exist twice; the caller checks. */
    clientId?: string;
    roomId: string;
    senderId: string;
    content: string;
    type?: MessageType;
    replyTo?: ReplyTo;
    forwardedFrom?: LocalMessage["forwardedFrom"];
    transferInfo?: LocalMessage["transferInfo"];
    pollInfo?: LocalMessage["pollInfo"];
    callLinkInfo?: LocalMessage["callLinkInfo"];
    fileInfo?: LocalMessage["fileInfo"];
    linkPreview?: LocalMessage["linkPreview"];
    localBlobUrl?: string;
    uploadProgress?: number;
    systemMeta?: LocalMessage["systemMeta"];
  }): Promise<LocalMessage> {
    const clientId = params.clientId ?? crypto.randomUUID();
    const now = Date.now();
    const msgType = params.type ?? MessageType.text;

    const message: LocalMessage = {
      eventId: null,
      clientId,
      roomId: params.roomId,
      senderId: params.senderId,
      senderMatrixId: this.localSender(params.senderId),
      content: params.content,
      timestamp: now,
      type: msgType,
      status: "pending",
      version: 1,
      softDeleted: false,
      replyTo: params.replyTo,
      forwardedFrom: params.forwardedFrom,
      transferInfo: params.transferInfo,
      pollInfo: params.pollInfo,
      callLinkInfo: params.callLinkInfo,
      fileInfo: params.fileInfo,
      linkPreview: params.linkPreview,
      localBlobUrl: params.localBlobUrl,
      uploadProgress: params.uploadProgress,
      systemMeta: params.systemMeta,
    };

    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      const localId = await this.db.messages.add(message);
      message.localId = localId as number;

      // Atomically update room preview so sidebar reflects sent message instantly
      const preview = this.getPreviewText(msgType, params.content, params.fileInfo);
      await this.db.rooms.update(params.roomId, {
        lastMessagePreview: preview.slice(0, 200),
        lastMessageTimestamp: now,
        lastMessageSenderId: params.senderId,
        lastMessageType: msgType,
        lastMessageLocalStatus: "pending" as import("./schema").LocalMessageStatus,
        lastMessageReaction: null,
        // Details of the message this one replaces: a missed call left its
        // callInfo behind and the sent text showed in the list as a red
        // missed call (the server echo often loses the monotonic guard).
        lastMessageCallInfo: undefined,
        lastMessageSystemMeta: params.systemMeta,
        lastMessageDecryptionStatus: undefined,
        updatedAt: now,
      });
    });

    return message;
  }

  /** Generate preview text for sidebar display */
  private getPreviewText(type: MessageType, content: string, fileInfo?: { name?: string }): string {
    if (type === MessageType.image) return "[photo]";
    if (type === MessageType.video) return "[video]";
    if (type === MessageType.audio) return "[voice message]";
    if (type === MessageType.file) return fileInfo?.name || "[file]";
    if (type === MessageType.poll) return "[poll]";
    // The amount of a legacy JSON transfer is unverified — never show it.
    if (type === MessageType.transfer) return "[transfer] PKOIN";
    if (type === MessageType.callLink) return content; // "📞 <label>" — already human-readable
    return content;
  }

  private reportLateEcho(row: LocalMessage): void {
    if (row.redactWhenConfirmed || row.editWhenConfirmed) this.onLateEcho?.(row.clientId);
  }

  /** A verified live echo can be the only acknowledgement if the PUT response is lost. */
  async rememberOwnEcho(echo: EchoIdentity): Promise<boolean> {
    if (!echo.eventId || !echo.senderMatrixId || !echo.clientId) return false;
    const eventId = echo.eventId;
    return this.db.transaction("rw", [this.db.messages, this.db.rooms, this.db.attachments], async () => {
      const rows = await this.db.messages.where("clientId").equals(echo.clientId)
        .filter(row => matchesEcho(row, echo)).limit(2).toArray();
      const row = rows[0];
      if (rows.length !== 1 || !row.localId) return false;
      if (!row.eventId || !row.senderMatrixId) {
        await this.db.messages.update(row.localId, { eventId: echo.eventId, senderMatrixId: echo.senderMatrixId });
      }
      if (row.status !== "synced" || row.localBlobUrl) await this.finishOwnEcho(row, eventId);
      this.reportLateEcho(row);
      return true;
    });
  }

  /** Restore the URL and the exact encryption metadata persisted before
   *  the PUT. A WebView blob URL is valid only in the creating document. */
  async finishOwnEcho(row: LocalMessage, eventId: string): Promise<void> {
    if (row.fileInfo && row.localId && isOptimisticOnlyFileUrl(row.fileInfo.url)) {
      const upload = await this.db.attachments.where("messageLocalId").equals(row.localId)
        .filter(a => a.status === "uploaded" && isServerFileUrl(a.remoteUrl)).first();
      if (upload?.remoteUrl) {
        await this.confirmMediaSent(row.clientId, eventId, {
          ...row.fileInfo, url: upload.remoteUrl,
          ...(upload.encryptionSecrets ? { secrets: upload.encryptionSecrets as typeof row.fileInfo.secrets } : {}),
        }, row.roomId);
        return;
      }
    }
    await this.confirmSent(row.clientId, eventId, row.roomId);
  }

  /** Insert or update a message from the server (incoming sync).
   *  Returns "inserted" | "updated" | "duplicate". */
  async upsertFromServer(msg: LocalMessage, clearedAtTs?: number): Promise<"inserted" | "updated" | "duplicate"> {
    // Write-guard: skip events that predate the clear-history marker
    if (clearedAtTs && msg.timestamp <= clearedAtTs) {
      return "duplicate";
    }

    // 1. Check if this is our own message echo (match by clientId)
    if (msg.clientId) {
      const existing = await this.getByClientId(msg.clientId);
      if (existing && matchesEcho(existing, msg)) {
        // Self-heal local fileInfo when the optimistic insert wrote a
        // blob:/data: URL (createLocal in use-messages.ts puts the local
        // preview blob URL into fileInfo.url) and the server echo carries
        // a real mxc:// or http(s):// URL. Without this, a race where the
        // /sync echo arrives before confirmMediaSent — or where the
        // send-engine's catch path drops the op early because the row is
        // already "synced" (WEE-40 guard) — leaves a dead blob: URL in
        // fileInfo.url forever. After reload the bubble fast-fails through
        // downloadAndDecrypt's blob-guard and surfaces a misleading
        // "Файл повреждён или не пришёл с источника" toast on a message
        // that actually reached the peer.
        const healedFileInfo = healFileInfoFromEcho(existing.fileInfo, msg.fileInfo);
        // Inbound rows get clientId `srv_<eventId>` (EventWriter), so a
        // re-write of someone else's message lands here, not in step 2.
        const repair = serverRepairPatch(existing, msg) ?? {};

        // If upload is still in-flight (has localBlobUrl) and hasn't failed,
        // only store eventId — let confirmMediaSent handle the final status transition.
        // If the message is already "failed", the upload pipeline is dead and we should
        // accept the server echo as the source of truth.
        if (existing.localBlobUrl && existing.status !== "failed") {
          await this.db.messages.update(existing.localId!, {
            eventId: msg.eventId,
            serverTs: msg.serverTs ?? msg.timestamp,
            // Merge local-only fields that the server echo may lack
            linkPreview: existing.linkPreview ?? msg.linkPreview,
            ...(healedFileInfo ? { fileInfo: healedFileInfo } : {}),
            ...repair,
          });
        } else {
          await this.db.messages.update(existing.localId!, {
            eventId: msg.eventId,
            status: "synced" as LocalMessageStatus,
            serverTs: msg.serverTs ?? msg.timestamp,
            // Merge local-only fields: prefer local (set during optimistic insert),
            // fall back to server (parsed from url_preview in event content)
            linkPreview: existing.linkPreview ?? msg.linkPreview,
            localBlobUrl: existing.localBlobUrl ?? msg.localBlobUrl,
            ...(healedFileInfo ? { fileInfo: healedFileInfo } : {}),
            ...repair,
          });
        }
        this.reportLateEcho(existing);
        return "updated";
      }
    }

    // 2. Check if eventId already exists (duplicate sync)
    if (msg.eventId) {
      const byEvent = await this.db.messages.where("eventId").equals(msg.eventId).filter((row) => row.roomId === msg.roomId).first();
      if (byEvent) {
        const patch = serverRepairPatch(byEvent, msg);
        if (patch && byEvent.localId) {
          await this.db.messages.update(byEvent.localId, patch);
          return "updated";
        }
        return "duplicate";
      }
    }

    // 3. New message from another user
    await this.db.messages.add(serverRow(msg));
    return "inserted";
  }

  /** Bulk insert messages (e.g., initial room load / pagination). One transaction:
   *  a page of history and the sync can bring the same message at the same
   *  moment, and neither may look for it before the other has stored it. */
  async bulkInsert(messages: LocalMessage[], clearedAtTs?: number): Promise<void> {
    // Write-guard: skip events that predate the clear-history marker
    if (clearedAtTs) {
      messages = messages.filter(m => m.timestamp > clearedAtTs);
    }
    if (messages.length === 0) return;
    await this.db.transaction("rw", this.db.messages, () => this.insertMissing(messages));
  }

  private async insertMissing(messages: LocalMessage[]): Promise<void> {
    const eventIds = messages
      .map((m) => m.eventId)
      .filter((id): id is string => id !== null);

    const roomKey = (room: string, id: string) => JSON.stringify([room, id]);
    // Collect existing eventIds
    const existingEventIds = new Set<string>();
    if (eventIds.length > 0) {
      const existingEvents = await this.db.messages
        .where("eventId")
        .anyOf(eventIds)
        .toArray();
      const incomingByEventId = new Map(
        messages.filter((m) => m.eventId).map((m) => [roomKey(m.roomId, m.eventId!), m]),
      );
      for (const e of existingEvents) {
        if (!e.eventId) continue;
        const incoming = incomingByEventId.get(roomKey(e.roomId, e.eventId));
        if (!incoming) continue;
        existingEventIds.add(roomKey(e.roomId, e.eventId));
        const patch = serverRepairPatch(e, incoming);
        if (patch && e.localId) await this.db.messages.update(e.localId, patch);
      }
    }

    // Collect clientIds to check against pending messages
    const clientIds = messages
      .map((m) => m.clientId)
      .filter((id): id is string => !!id);
    const existingClientIds = new Set<string>();
    if (clientIds.length > 0) {
      const existingByClient = await this.db.messages
        .where("clientId")
        .anyOf(clientIds)
        .toArray();
      const incomingByClient = new Map(messages.filter((m) => m.clientId).map((m) => [roomKey(m.roomId, m.clientId!), m]));
      for (const e of existingByClient) {
        if (!e.clientId) continue;
        const key = roomKey(e.roomId, e.clientId);
        const incoming = incomingByClient.get(key);
        if (!incoming || !matchesEcho(e, incoming)) continue;
        existingClientIds.add(key);
        // Also update pending messages with server eventId
        if (!e.eventId || e.status === "pending" || e.status === "syncing") {
          if (incoming?.eventId && e.localId) {
            // Self-heal: same rationale as upsertFromServer — adopt the
            // server-side fileInfo when the optimistic local copy still
            // has a blob:/data: URL, so reload doesn't surface a dead
            // blob (WEE-40).
            const healedFileInfo = healFileInfoFromEcho(e.fileInfo, incoming.fileInfo);
            await this.db.messages.update(e.localId, {
              eventId: incoming.eventId,
              ...(incoming.senderMatrixId ? { senderMatrixId: incoming.senderMatrixId } : {}),
              status: "synced" as LocalMessageStatus,
              serverTs: incoming.serverTs ?? incoming.timestamp,
              ...(healedFileInfo ? { fileInfo: healedFileInfo } : {}),
            });
          }
        }
        this.reportLateEcho(e);
      }
    }

    const filtered = messages.filter(
      (m) =>
        (!m.eventId || !existingEventIds.has(roomKey(m.roomId, m.eventId))) &&
        (!m.clientId || !existingClientIds.has(roomKey(m.roomId, m.clientId))),
    );

    if (filtered.length > 0) {
      await this.db.messages.bulkAdd(filtered.map(serverRow));
    }
  }

  // ---------------------------------------------------------------------------
  // Mutations (local-first, queue sync separately)
  // ---------------------------------------------------------------------------

  /** Mark a message as edited (local optimistic update) */
  async editLocal(eventId: string, newContent: string, editTs?: number): Promise<void> {
    await this.db.messages
      .where("eventId")
      .equals(eventId)
      .modify((msg: LocalMessage) => {
        // Skip stale edit if a newer one was already applied
        if (editTs && msg.lastEditTs && editTs < msg.lastEditTs) return;
        msg.content = newContent;
        msg.edited = true;
        msg.version++;
        if (editTs) msg.lastEditTs = editTs;
      });
  }

  /** Soft-delete a message locally.
   *
   *  Matches by `eventId` first, falling back to `clientId` when no row was
   *  touched. A pending message (not yet confirmed by the server) has
   *  `eventId: null` and is identified only by its clientId — `deleteMessage`
   *  passes `eventId ?? clientId`, so without the clientId fallback the
   *  redaction was a silent no-op for pending messages (WEE-66 / #773, #864).
   *  Server redactions always carry a `$eventId`, and clientIds are UUIDs, so
   *  the two id spaces never collide. */
  async softDelete(id: string): Promise<void> {
    const patch = { softDeleted: true, deletedAt: Date.now() };
    const touched = await this.db.messages
      .where("eventId")
      .equals(id)
      .modify(patch);
    if (touched === 0) {
      await this.db.messages
        .where("clientId")
        .equals(id)
        .modify(patch);
    }
  }

  /** Mark replyTo.deleted on all messages referencing a given eventId */
  async markReplyDeleted(deletedEventId: string): Promise<void> {
    // No index on nested replyTo.id — full table filter is unavoidable without schema migration.
    // Uses modify() to avoid read-modify-write race with concurrent reaction/edit updates.
    await this.db.messages
      .filter((m) => m.replyTo?.id === deletedEventId)
      .modify((m: LocalMessage) => {
        if (m.replyTo) {
          m.replyTo.deleted = true;
          m.replyTo.senderId = "";
          m.replyTo.content = "";
        }
      });
  }

  /** Patch unresolved replyTo on messages that were stored before the
   *  referenced message was available. Only overwrites when the existing
   *  replyTo has empty senderId AND content AND is not marked deleted.
   *  Called after loadRoomMessages resolves replies from timeline/Dexie. */
  async patchUnresolvedReplies(
    patches: { eventId: string; replyTo: ReplyTo }[],
  ): Promise<number> {
    if (patches.length === 0) return 0;
    let patched = 0;
    await this.db.transaction("rw", this.db.messages, async () => {
      for (const patch of patches) {
        const count = await this.db.messages
          .where("eventId")
          .equals(patch.eventId)
          .modify((msg: LocalMessage) => {
            // Only patch if replyTo exists, is unresolved, and not deleted
            if (
              msg.replyTo &&
              !msg.replyTo.deleted &&
              !msg.replyTo.senderId &&
              !msg.replyTo.content
            ) {
              msg.replyTo.senderId = patch.replyTo.senderId;
              msg.replyTo.content = patch.replyTo.content;
              msg.replyTo.type = patch.replyTo.type;
            }
          });
        patched += count;
      }
    });
    return patched;
  }

  /** Update reactions on a message */
  async updateReactions(
    eventId: string,
    reactions: LocalMessage["reactions"],
  ): Promise<void> {
    await this.db.messages
      .where("eventId")
      .equals(eventId)
      .modify({ reactions });
  }

  /** Set the reactions of many messages at once, writing only rows whose
   *  reactions actually differ — one read, and one rw transaction only when
   *  something changed. A history reload used to open a transaction per
   *  message with reactions on every room open, changed or not.
   *  Returns the number of rows written. */
  async bulkUpdateReactions(
    entries: ReadonlyArray<{ eventId: string; reactions: LocalMessage["reactions"] }>,
  ): Promise<number> {
    if (entries.length === 0) return 0;
    const rows = await this.getByEventIds(entries.map((e) => e.eventId));
    const byEventId = new Map(rows.map((r) => [r.eventId!, r]));
    const changed = entries.filter((e) => {
      const row = byEventId.get(e.eventId);
      return row?.localId != null && !reactionsEqual(row.reactions, e.reactions);
    });
    if (changed.length === 0) return 0;
    await this.db.transaction("rw", this.db.messages, async () => {
      for (const e of changed) {
        await this.db.messages.update(byEventId.get(e.eventId)!.localId!, { reactions: e.reactions });
      }
    });
    return changed.length;
  }

  /** Overwrite the fileInfo of a message identified by eventId. Used by
   *  the download-side lazy heal path (`use-file-download.ts`) when an
   *  optimistic `blob:` URL has lingered in Dexie because confirmMediaSent
   *  never ran — we refetch the event from Matrix and patch the row in
   *  place so the next render uses a real mxc URL (WEE-40).
   *
   *  Also clears `localBlobUrl` so that `mappers.ts`'s
   *  `local.localBlobUrl || local.fileInfo.url` fallback does not re-mask
   *  the healed url with the dead blob: on the next render. Skipping this
   *  would defeat the heal — the dead blob would resurface every reload. */
  async updateFileInfo(eventId: string, fileInfo: LocalMessage["fileInfo"]): Promise<void> {
    await this.db.messages
      .where("eventId")
      .equals(eventId)
      .modify({ fileInfo, localBlobUrl: undefined });
  }

  /** Update poll info on a message */
  async updatePollInfo(
    eventId: string,
    pollInfo: LocalMessage["pollInfo"],
  ): Promise<void> {
    await this.db.messages
      .where("eventId")
      .equals(eventId)
      .modify({ pollInfo });
  }

  /** Update message status */
  async updateStatus(
    identifier: { eventId?: string; clientId?: string },
    status: LocalMessageStatus,
    sendError?: string,
  ): Promise<void> {
    // Callback form — Dexie's plain-object modify skips `undefined` keys, so
    // `uploadProgress: undefined` would leave a stale percent on the bubble
    // and a missing `sendError` arg would never clear a previous value.
    const apply = (msg: LocalMessage) => {
      // A server echo may arrive between the queue's last check and this write.
      if (identifier.clientId && status === "failed" && (msg.eventId || msg.status === "synced")) return;
      msg.status = status;
      if (status === "failed") {
        if (sendError) msg.sendError = sendError;
        else delete msg.sendError;
        delete msg.uploadProgress;
        delete msg.uploadPhase;
      } else {
        delete msg.sendError;
      }
    };
    if (identifier.eventId) {
      await this.db.messages.where("eventId").equals(identifier.eventId).modify(apply);
    } else if (identifier.clientId) {
      await this.db.messages.where("clientId").equals(identifier.clientId).modify(apply);
    }
  }

  /** Mark a pending message as failed (e.g. enqueue error).
   *
   *  Also mirrors the failed status onto the room's chat-list preview
   *  (`lastMessageLocalStatus`), but only when this message is still the
   *  room's last one — a timestamp guard symmetric to
   *  RoomRepository.syncLastMessageLocalStatus, so a stale failure can't
   *  overwrite the badge of a newer message. Without this the bubble shows
   *  «не доставлено» while the sidebar preview stays «отправляется» (WEE-85,
   *  closing the WEE-64 gap that only the SyncEngine fail-path covered).
   *
   *  Unlike SyncEngine.markMessageFailed this has NO already-confirmed (WEE-40)
   *  guard — safe because its callers fire on a *synchronous* enqueue failure,
   *  before any send is in flight, so there is no server-echo race to lose to.
   *  Do not reuse from a post-send/async context without adding that guard. */
  async markFailed(clientId: string, sendError?: string): Promise<void> {
    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      const msg = await this.db.messages.where("clientId").equals(clientId).first();
      if (!msg) return;
      await this.db.messages
        .where("clientId")
        .equals(clientId)
        .modify((msg) => {
          msg.status = "failed";
          if (sendError) msg.sendError = sendError;
          else delete msg.sendError;
          delete msg.uploadProgress;
          delete msg.uploadPhase;
        });
      const room = await this.db.rooms.get(msg.roomId);
      if (room && room.lastMessageTimestamp === msg.timestamp) {
        await this.db.rooms.update(msg.roomId, {
          lastMessageLocalStatus: "failed" as LocalMessageStatus,
        });
      }
    });
  }

  /** Update the eventId on a pending message (after server confirms) */
  async confirmSent(clientId: string, eventId: string, roomId?: string): Promise<void> {
    await this.db.transaction("rw", [this.db.messages, this.db.rooms], async () => {
      const local = await this.reconcileConfirmedRow(clientId, eventId, roomId);
      if (!local?.localId) return;
      await this.db.messages.update(local.localId, {
        eventId, status: "synced", serverTs: Date.now(), sendError: undefined,
        uploadProgress: undefined, uploadPhase: undefined, localBlobUrl: undefined,
      });
      await this.confirmPreview(local, eventId);
    });
  }

  private async confirmPreview(local: LocalMessage, eventId: string): Promise<void> {
    const room = await this.db.rooms.get(local.roomId);
    if (room?.lastMessageTimestamp !== local.timestamp) return;
    await this.db.rooms.update(local.roomId, { lastMessageLocalStatus: "synced", lastMessageEventId: eventId });
  }

  /** Drop rows that already hold `eventId` under a different clientId.
   *  Bastyon's /sync echo carries no `unsigned.transaction_id`, so when a
   *  send lands server-side but the SDK throws (timeout), the local row goes
   *  "failed" and the echo is inserted as a separate `srv_<eventId>` row.
   *  The retry reuses the clientId as txnId, the server dedupes it and
   *  returns the SAME eventId — without this the sender sees the message
   *  twice while the peer sees it once. The local row wins (it carries the
   *  clientId, link preview, blob URL); reactions from the echo carry over.
   *  Must run inside a transaction that covers `messages`. */
  private async reconcileConfirmedRow(clientId: string, eventId: string, roomId?: string): Promise<LocalMessage | undefined> {
    const rows = await this.db.messages.where("clientId").equals(clientId)
      .filter(row => (!roomId || row.roomId === roomId) && (!row.eventId || row.eventId === eventId)).limit(2).toArray();
    const local = rows[0];
    if (rows.length !== 1 || !local.localId) return;
    const owner = this.localSender(local.senderId);
    if (local.senderMatrixId && owner && local.senderMatrixId !== owner) return;
    if (owner && !local.senderMatrixId) await this.db.messages.update(local.localId, { senderMatrixId: owner });
    const author = local.senderMatrixId ?? owner;
    const echoes = await this.db.messages
      .where("eventId")
      .equals(eventId)
      .filter((m) => m.clientId !== clientId && m.roomId === local.roomId && m.senderId === local.senderId &&
        (!m.senderMatrixId || !author || m.senderMatrixId === author))
      .toArray();
    if (echoes.length === 0) return local;
    const echoReactions = echoes.find((m) => m.reactions && Object.keys(m.reactions).length > 0)?.reactions;
    if (echoReactions && (!local.reactions || Object.keys(local.reactions).length === 0)) {
      await this.db.messages.update(local.localId!, { reactions: echoReactions });
    }
    await this.db.messages.bulkDelete(echoes.map((m) => m.localId!));
    return local;
  }

  /** Update upload progress for a media message */
  async updateUploadProgress(clientId: string, progress: number): Promise<void> {
    await this.db.messages
      .where("clientId")
      .equals(clientId)
      .modify({ uploadProgress: progress });
  }

  /** Mark media upload as complete — clear upload fields, update fileInfo URL */
  async confirmMediaSent(
    clientId: string,
    eventId: string,
    serverFileInfo: LocalMessage["fileInfo"],
    roomId: string,
  ): Promise<void> {
    await this.db.transaction('rw', [this.db.messages, this.db.rooms], async () => {
      const local = await this.reconcileConfirmedRow(clientId, eventId, roomId);
      if (!local?.localId) return;
      await this.db.messages.update(local.localId, {
        eventId,
        status: "synced",
        serverTs: Date.now(),
        fileInfo: serverFileInfo,
        uploadProgress: undefined,
        uploadPhase: undefined,
        sendError: undefined,
        localBlobUrl: undefined,
      });
      await this.confirmPreview(local, eventId);
    });
  }

  /** Every `[roomId, status]` key of the `[roomId+status]` index whose status
   *  matches. `messages` has no standalone `status` index — `where("status")`
   *  throws SchemaError — so cross-room status lookups walk the distinct keys
   *  of the compound index (one key-cursor step per room × status) and then
   *  query each room through the index. */
  private async roomStatusKeys(status: LocalMessageStatus): Promise<[string, LocalMessageStatus][]> {
    const keys: unknown[] = await this.db.messages.orderBy("[roomId+status]").uniqueKeys();
    return keys.filter(
      (k): k is [string, LocalMessageStatus] =>
        Array.isArray(k) && typeof k[0] === "string" && k[1] === status,
    );
  }

  /** Recover legacy uploads and interrupted text inserts in the same startup
   *  scan. The queue owns retries and the final status of persisted sends.
   *  @param maxAgeMs — only recover messages older than this (default 2 min) */
  async recoverStuckMedia(maxAgeMs = 2 * 60 * 1000): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    const keys = await this.roomStatusKeys("pending");
    return this.db.transaction("rw", [this.db.messages, this.db.pendingOps, this.db.attachments, this.db.rooms], async () => {
      const queued = new Set<string>();
      const queuedText = new Set<string>();
      await this.db.pendingOps.where("status").anyOf("pending", "syncing").each(op => {
        if (op.type === "send_file") queued.add(op.clientId);
        if (op.type === "send_message") queuedText.add(op.clientId);
      });
      // Older versions could already have marked a live upload failed and
      // removed its progress (and thus the Cancel control) on a previous boot.
      if (queued.size) {
        await this.db.messages.where("clientId").anyOf([...queued])
          .filter(m => !m.eventId && (m.status === "failed" || (m.status === "pending" && m.uploadProgress == null)))
          .modify(m => {
            m.status = "pending";
            m.uploadProgress = 0;
            delete m.sendError;
          });
      }
      let count = 0;
      for (const key of keys) {
        // Previous builds dropped the op on a verified echo without
        // finishing the message. There may be no work left for SyncEngine.
        const stranded = await this.db.messages.where("[roomId+status]").equals(key)
          .filter(m => m.timestamp < cutoff && !queued.has(m.clientId) && !queuedText.has(m.clientId)
            && !m.softDeleted && !m.deleted).toArray();
        for (const row of stranded) {
          if (row.eventId) {
            await this.finishOwnEcho(row, row.eventId);
            continue;
          }
          // A pre-transaction build could die between createLocal and
          // enqueue. Never guess delivery from the body or silently resend.
          const ownText = row.type === MessageType.text && this.owner?.address === row.senderId
            && !!row.clientId && !row.clientId.startsWith("srv_")
            && (!row.senderMatrixId || row.senderMatrixId === this.owner.getMatrixId());
          if (row.uploadProgress === undefined && !ownText) continue;
          await this.markFailed(row.clientId);
          count++;
        }
      }
      return count;
    });
  }

  /** Remove cancelled upload messages older than the cutoff (cleanup from previous sessions) */
  async cleanupCancelledUploads(maxAgeMs = 5 * 60 * 1000): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    const cancelled: LocalMessage[] = [];
    for (const key of await this.roomStatusKeys("cancelled")) {
      cancelled.push(
        ...(await this.db.messages
          .where("[roomId+status]")
          .equals(key)
          .filter((m) => m.timestamp < cutoff)
          .toArray()),
      );
    }

    if (cancelled.length === 0) return 0;

    const ids = cancelled.map((m) => m.localId!).filter(Boolean);
    await this.db.messages.bulkDelete(ids);
    return ids.length;
  }

  /** Get the room ID for a given event (used by sync engine) */
  async getRoomIdForEvent(eventId: string): Promise<string | undefined> {
    const msg = await this.getByEventId(eventId);
    return msg?.roomId;
  }

  /** Count messages in a room */
  async countInRoom(roomId: string): Promise<number> {
    return this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, Dexie.minKey], [roomId, Dexie.maxKey])
      .count();
  }

  /** Delete all timeline messages in a room at or before a given timestamp.
   *  Returns count of deleted messages. */
  async purgeBeforeTimestamp(roomId: string, timestamp: number): Promise<number> {
    return this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, Dexie.minKey], [roomId, timestamp], true, true)
      .delete();
  }

  // ---------------------------------------------------------------------------
  // Unread UX helpers
  // ---------------------------------------------------------------------------

  /** Load messages around a timestamp for jump-to-unread.
   *  Returns `beforeCount` messages before ts + messages after ts up to `afterCount`.
   *  `anchorIndex` — first message strictly after `timestamp` (aligned with the "after" query lower bound). */
  async getMessagesAroundTimestamp(
    roomId: string,
    timestamp: number,
    beforeCount = 15,
    afterCount = 35,
    clearedAtTs?: number,
  ): Promise<{ messages: LocalMessage[]; anchorIndex: number }> {
    const lower = clearedAtTs ?? Dexie.minKey;
    // Drop only the local-only phantom — server-redacted messages stay so
    // jump-to-unread renders the «Сообщение удалено» placeholder consistently
    // with getMessages (WEE-81, narrowing WEE-66 / #864).
    const [before, after] = await Promise.all([
      this.db.messages
        .where("[roomId+timestamp]")
        .between([roomId, lower], [roomId, timestamp], !clearedAtTs, true)
        .reverse()
        .filter((m) => !isLocalOnlyPhantom(m))
        .limit(beforeCount)
        .toArray(),
      this.db.messages
        .where("[roomId+timestamp]")
        .between([roomId, timestamp], [roomId, Dexie.maxKey], false, true)
        .filter((m) => !isLocalOnlyPhantom(m))
        .limit(afterCount)
        .toArray(),
    ]);

    const merged = [...before.reverse(), ...after];
    const messages = sortLocalMessagesTimelineAsc(merged);
    let anchorIndex = messages.findIndex(m => m.timestamp > timestamp);
    if (anchorIndex === -1) anchorIndex = messages.length;
    return { messages, anchorIndex };
  }

  /** Count inbound messages after a timestamp (for unread count on banner). */
  async countInboundAfter(
    roomId: string,
    afterTimestamp: number,
    excludeSenderId: string,
    clearedAtTs?: number,
  ): Promise<number> {
    const effectiveAfter = clearedAtTs ? Math.max(afterTimestamp, clearedAtTs) : afterTimestamp;
    return this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, effectiveAfter], [roomId, Dexie.maxKey], false, true)
      .filter(m => m.senderId !== excludeSenderId && !m.softDeleted && !m.deleted)
      .count();
  }

  /** Get the last message at or before a timestamp. */
  async getLastMessageAtOrBefore(
    roomId: string,
    timestamp: number,
    clearedAtTs?: number,
  ): Promise<LocalMessage | undefined> {
    const lower = clearedAtTs ?? Dexie.minKey;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, timestamp], !clearedAtTs, true)
      .reverse()
      .limit(1)
      .toArray();
    return msgs[0];
  }

  /** Newest message in a room that the timeline still shows (not deleted,
   *  not a cancelled upload awaiting cleanup). */
  async getLastVisible(roomId: string, clearedAtTs?: number): Promise<LocalMessage | undefined> {
    const lower = clearedAtTs ?? Dexie.minKey;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, Dexie.maxKey], !clearedAtTs, true)
      .reverse()
      .filter((m) => !m.softDeleted && !m.deleted && m.status !== "cancelled")
      .limit(1)
      .toArray();
    return msgs[0];
  }

  /** Get the timestamp of the last inbound (non-own) message in a room */
  async getLastInboundTimestamp(roomId: string, myAddress: string, clearedAtTs?: number): Promise<number> {
    const lower = clearedAtTs ?? Dexie.minKey;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, Dexie.maxKey], !clearedAtTs, true)
      .reverse()
      .filter(m => m.senderId !== myAddress)
      .limit(1)
      .toArray();
    return msgs[0]?.timestamp ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Context & forward pagination (jump-to-message)
  // ---------------------------------------------------------------------------

  /** Find a message by eventId and return it with surrounding context.
   *  Returns `contextSize` messages before and after the target. */
  async getMessageContext(
    roomId: string,
    targetEventId: string,
    contextSize = 25,
    clearedAtTs?: number,
  ): Promise<{ messages: LocalMessage[]; targetIndex: number } | null> {
    const target = await this.getByEventId(targetEventId);
    if (!target || target.roomId !== roomId) return null;
    if (clearedAtTs && target.timestamp <= clearedAtTs) return null;
    // A server-redacted target (found by eventId) still renders as the
    // «Сообщение удалено» placeholder, so jumping to it is valid — only a
    // local-only phantom truly isn't in the timeline (WEE-81). Since the
    // lookup is by eventId, the target always has one and can't be a phantom.
    if (isLocalOnlyPhantom(target)) return null;

    const lower = clearedAtTs ?? Dexie.minKey;
    const [before, after] = await Promise.all([
      this.db.messages
        .where("[roomId+timestamp]")
        .between([roomId, lower], [roomId, target.timestamp], !clearedAtTs, false)
        .reverse()
        .filter((m) => !isLocalOnlyPhantom(m))
        .limit(contextSize)
        .toArray(),
      this.db.messages
        .where("[roomId+timestamp]")
        .between([roomId, target.timestamp], [roomId, Dexie.maxKey], false, true)
        .filter((m) => !isLocalOnlyPhantom(m))
        .limit(contextSize)
        .toArray(),
    ]);

    const all = sortLocalMessagesTimelineAsc([...before.reverse(), target, ...after]);
    const targetIndex = all.findIndex(m => m.eventId === targetEventId);

    return { messages: all, targetIndex };
  }

  /** Load messages after a given timestamp (forward pagination for detached mode).
   *  Mirrors `getMessages`' phantom exclusion (WEE-81): forward pagination is
   *  rendered directly (MessageList.doLoadNewer), so a just-deleted local-only
   *  phantom (newest timestamp, no eventId) must be dropped here too — while a
   *  server-redacted message stays and renders its placeholder. */
  async getMessagesAfter(
    roomId: string,
    afterTimestamp: number,
    limit = 50,
    clearedAtTs?: number,
  ): Promise<LocalMessage[]> {
    const effectiveAfter = clearedAtTs ? Math.max(afterTimestamp, clearedAtTs) : afterTimestamp;
    const msgs = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, effectiveAfter], [roomId, Dexie.maxKey], false, true)
      .filter((m) => !isLocalOnlyPhantom(m))
      .limit(limit)
      .toArray();
    return sortLocalMessagesTimelineAsc(msgs);
  }

  /** The next unlistened voice message after `after` in the room — the voice
   *  player's auto-advance (`voice-queue.ts`). `after` is the current message's
   *  timestamp and timeline id (`eventId ?? clientId`, i.e. `Message.id`), so a
   *  message sharing the timestamp is ordered by `compareLocalMessagesTimelineAsc`
   *  instead of being dropped by an exclusive range. Skips deleted rows, rows
   *  without a file, `excludeSenderId`'s own messages and listened ones. Reads
   *  at most `scanLimit` rows so a long text tail after the last voice stays
   *  cheap. */
  async getNextAudioAfter(
    roomId: string,
    after: { timestamp: number; id: string },
    opts: { excludeSenderId?: string; clearedAtTs?: number; scanLimit?: number } = {},
  ): Promise<LocalMessage | undefined> {
    const { excludeSenderId, clearedAtTs, scanLimit = 200 } = opts;
    const lower = clearedAtTs !== undefined ? Math.max(after.timestamp, clearedAtTs) : after.timestamp;
    const rows = await this.db.messages
      .where("[roomId+timestamp]")
      .between([roomId, lower], [roomId, Dexie.maxKey], true, true)
      .limit(scanLimit)
      .toArray();

    const cursor = { timestamp: after.timestamp, eventId: after.id, clientId: after.id } as LocalMessage;
    const candidates = sortLocalMessagesTimelineAsc(rows).filter((m) =>
      compareLocalMessagesTimelineAsc(m, cursor) > 0 &&
      (clearedAtTs === undefined || m.timestamp > clearedAtTs) &&
      m.type === MessageType.audio &&
      !m.deleted &&
      !m.softDeleted &&
      !!m.fileInfo?.url &&
      (excludeSenderId === undefined || m.senderId !== excludeSenderId),
    );
    if (candidates.length === 0) return undefined;

    const listened = await this.db.listenedMessages.bulkGet(candidates.map(localMessageTimelineId));
    return candidates.find((_, i) => listened[i] === undefined);
  }

}
