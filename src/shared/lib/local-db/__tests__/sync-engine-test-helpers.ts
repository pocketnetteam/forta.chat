/**
 * Shared helpers for SyncEngine / messaging-pipeline tests.
 *
 * The Matrix client must still be mocked in each test file
 * (`vi.mock("@/entities/matrix")`) — vi.mock is file-hoisted and cannot live here.
 */
import Dexie from "dexie";
import { expect, vi } from "vitest";
import { SyncEngine } from "../sync-engine";
import { MessageRepository } from "../message-repository";
import { RoomRepository } from "../room-repository";
import type {
  PendingOperation,
  LocalMessage,
  LocalRoom,
  DecryptionJob,
} from "../schema";

/** fake-indexeddb answers one request per real turn of the event loop. */
async function dbTurns(n: number): Promise<void> {
  for (let turn = 0; turn < n; turn++) await new Promise(resolve => setImmediate(resolve));
}

/** Let due timers fire and the SyncEngine work they start settle, `n` times over.
 *  One send takes about 30 DB turns; on a busy machine a timer brings only one. */
export async function waitTicks(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    await dbTurns(20);
  }
}

/** Stop the engine, drain async work, then tear down the test Dexie DB safely. */
export async function disposeSyncEngineHarness(h: {
  engine: SyncEngine;
  db: Dexie;
}): Promise<void> {
  h.engine.dispose();
  await waitTicks(5);
  try {
    await h.db.close();
  } catch {
    // already closed
  }
  await h.db.delete();
}

// ---------------------------------------------------------------------------
// Messaging TestDb + outbound harness
// ---------------------------------------------------------------------------

export const DEFAULT_ROOM_ID = "!room:server";
export const DEFAULT_SENDER = "PMyAddress123456789012345678901234";

/** Dexie schema shared by SyncEngine + DecryptionWorker pipeline tests. */
export class MessagingTestDb extends Dexie {
  messages!: Dexie.Table<LocalMessage, number>;
  rooms!: Dexie.Table<LocalRoom, string>;
  pendingOps!: Dexie.Table<PendingOperation, number>;
  attachments!: Dexie.Table<{ id?: number; messageLocalId?: number; localBlob?: Blob; remoteUrl?: string; size?: number; status?: string }, number>;
  users!: Dexie.Table<{ address: string }, string>;
  syncState!: Dexie.Table<{ key: string; value: string | number }, string>;
  decryptionQueue!: Dexie.Table<DecryptionJob, number>;
  listenedMessages!: Dexie.Table<{ messageId: string }, string>;

  constructor(name: string) {
    super(name, { indexedDB, IDBKeyRange });
    this.version(1).stores({
      messages:
        "++localId, eventId, clientId, [roomId+timestamp], [roomId+status], senderId, [roomId+decryptionStatus+timestamp]",
      rooms: "id, updatedAt, membership, isDeleted",
      pendingOps:
        "++id, [roomId+createdAt], status, clientId, [status+nextAttemptAt]",
      attachments: "++id, messageLocalId, status",
      users: "address, updatedAt",
      syncState: "key",
      decryptionQueue: "++id, eventId, roomId, status, [status+nextAttemptAt]",
      listenedMessages: "messageId",
    });
  }
}

export function createMessagingTestDb(name?: string): MessagingTestDb {
  return new MessagingTestDb(
    name ?? `messaging-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
}

/** Controllable PcryptoRoomInstance stub used by SyncEngine encrypt decisions. */
export interface RoomCryptoStub {
  ensureMembers: ReturnType<typeof vi.fn>;
  canBeEncrypt: () => boolean;
  requiresEncryption: () => boolean;
  encryptEvent: ReturnType<typeof vi.fn>;
  getKeysLoadState?: () => string;
  prepare?: ReturnType<typeof vi.fn>;
}

export type CryptoPresetName =
  | "encryptReady"
  | "keysLoading"
  | "requiresEncryptionNoKeys"
  | "publicPlaintext";

export function createRoomCryptoStub(preset: CryptoPresetName = "encryptReady"): RoomCryptoStub {
  switch (preset) {
    case "encryptReady":
      return {
        ensureMembers: vi.fn(async () => undefined),
        canBeEncrypt: () => true,
        requiresEncryption: () => true,
        encryptEvent: vi.fn(async (text: string) => ({
          msgtype: "m.encrypted",
          body: `cipher:${text}`,
          block: 1,
          version: 2,
        })),
      };
    case "keysLoading": {
      // canBeEncrypt false + ENCRYPTION_REQUIRED throw path is reached only after
      // ensureMembers; soft-wait needs getKeysLoadState in loading/failed/idle.
      return {
        ensureMembers: vi.fn(async () => undefined),
        canBeEncrypt: () => false,
        requiresEncryption: () => true,
        encryptEvent: vi.fn(async () => {
          throw new Error("encryptEvent must not run while keys are loading");
        }),
        getKeysLoadState: () => "loading",
        prepare: vi.fn(async () => undefined),
      };
    }
    case "requiresEncryptionNoKeys":
      return {
        ensureMembers: vi.fn(async () => undefined),
        canBeEncrypt: () => false,
        requiresEncryption: () => true,
        encryptEvent: vi.fn(async () => {
          throw new Error("encryptEvent must not run without keys");
        }),
        // "loaded" with a real key gap → soft budget skipped, retries burn.
        getKeysLoadState: () => "loaded",
        prepare: vi.fn(async () => undefined),
      };
    case "publicPlaintext":
      return {
        ensureMembers: vi.fn(async () => undefined),
        canBeEncrypt: () => false,
        requiresEncryption: () => false,
        encryptEvent: vi.fn(async () => {
          throw new Error("encryptEvent must not run for public rooms");
        }),
      };
  }
}

export interface OutboundHarness {
  db: MessagingTestDb;
  engine: SyncEngine;
  messages: MessageRepository;
  rooms: RoomRepository;
  roomCrypto: RoomCryptoStub;
  getRoomCrypto: ReturnType<typeof vi.fn>;
  onChange: ReturnType<typeof vi.fn>;
  /** Flip canBeEncrypt / requiresEncryption after construction. */
  setCryptoPreset: (preset: CryptoPresetName) => void;
}

export interface CreateOutboundHarnessOpts {
  name?: string;
  cryptoPreset?: CryptoPresetName;
  /** Per-room crypto map; overrides the single preset when a roomId is present. */
  cryptoByRoom?: Record<string, RoomCryptoStub>;
}

export function createOutboundHarness(opts: CreateOutboundHarnessOpts = {}): OutboundHarness {
  const db = createMessagingTestDb(opts.name);
  const messages = new MessageRepository(db as never);
  const rooms = new RoomRepository(db as never);
  let roomCrypto = createRoomCryptoStub(opts.cryptoPreset ?? "encryptReady");
  const cryptoByRoom = opts.cryptoByRoom ?? {};
  const getRoomCrypto = vi.fn(async (roomId: string) => cryptoByRoom[roomId] ?? roomCrypto);
  const onChange = vi.fn();
  const engine = new SyncEngine(
    db as never,
    messages as never,
    rooms as never,
    getRoomCrypto as never,
    onChange,
  );

  return {
    db,
    engine,
    messages,
    rooms,
    get roomCrypto() {
      return roomCrypto;
    },
    getRoomCrypto,
    onChange,
    setCryptoPreset(preset: CryptoPresetName) {
      roomCrypto = createRoomCryptoStub(preset);
    },
  };
}

export async function seedRoom(
  db: MessagingTestDb,
  overrides: Partial<LocalRoom> = {},
): Promise<string> {
  const room: LocalRoom = {
    id: DEFAULT_ROOM_ID,
    name: "Test Room",
    isGroup: false,
    members: [DEFAULT_SENDER],
    membership: "join",
    unreadCount: 0,
    lastReadInboundTs: 0,
    lastReadOutboundTs: 0,
    updatedAt: 1,
    isDeleted: false,
    deletedAt: null,
    deleteReason: null,
    syncedAt: 0,
    hasMoreHistory: true,
    ...overrides,
  };
  await db.rooms.put(room);
  return room.id;
}

/** Seed a pendingOp row directly (edge cases that skip createLocal). */
export async function seedOp(
  db: MessagingTestDb,
  overrides: Partial<PendingOperation> = {},
): Promise<number> {
  return db.pendingOps.add({
    type: "send_message",
    roomId: DEFAULT_ROOM_ID,
    payload: { content: "hello" },
    status: "pending",
    retries: 0,
    maxRetries: 5,
    createdAt: Date.now(),
    clientId: `cli_${Math.random().toString(36).slice(2)}`,
    nextAttemptAt: 0,
    ...overrides,
  } as PendingOperation);
}

/**
 * Production-shaped outbound: optimistic local row + SyncEngine.enqueue.
 * Returns the local message (with clientId) after the op is queued.
 */
export async function sendTextViaQueue(
  h: OutboundHarness,
  content: string,
  opts: { roomId?: string; maxRetries?: number } = {},
): Promise<LocalMessage> {
  const roomId = opts.roomId ?? DEFAULT_ROOM_ID;
  const local = await h.messages.createLocal({
    roomId,
    senderId: DEFAULT_SENDER,
    content,
  });
  await h.engine.enqueue(
    "send_message",
    roomId,
    { content },
    local.clientId,
    opts.maxRetries ?? 5,
  );
  return local;
}

/** Simulate /sync echo confirming delivery before the SDK error surfaces (WEE-40). */
export async function injectSyncEcho(
  h: OutboundHarness,
  clientId: string,
  eventId = "$echo_event",
): Promise<void> {
  await h.db.messages.where("clientId").equals(clientId).modify({
    eventId,
    status: "synced",
  });
}

export async function waitUntilOpGone(
  db: MessagingTestDb,
  clientId: string,
  timeoutMs = 3000,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const op = await db.pendingOps.where("clientId").equals(clientId).first();
      expect(op).toBeUndefined();
    },
    { timeout: timeoutMs, interval: 10 },
  );
}

export async function waitUntilMessageStatus(
  db: MessagingTestDb,
  clientId: string,
  status: LocalMessage["status"],
  timeoutMs = 3000,
): Promise<LocalMessage> {
  let row: LocalMessage | undefined;
  await vi.waitFor(
    async () => {
      row = await db.messages.where("clientId").equals(clientId).first();
      expect(row?.status).toBe(status);
    },
    { timeout: timeoutMs, interval: 10 },
  );
  return row!;
}

export async function waitUntilOpStatus(
  db: MessagingTestDb,
  clientId: string,
  status: PendingOperation["status"],
  timeoutMs = 3000,
): Promise<PendingOperation> {
  let op: PendingOperation | undefined;
  await vi.waitFor(
    async () => {
      op = await db.pendingOps.where("clientId").equals(clientId).first();
      expect(op?.status).toBe(status);
    },
    { timeout: timeoutMs, interval: 10 },
  );
  return op!;
}

/** A deferred promise the Matrix mock can hang on until the test releases it. */
export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fake the clock but not setImmediate: fake-indexeddb runs on it. */
export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

/** Let fake time pass in steps. Dexie work started in a step gets turns to finish. */
export async function pass(ms: number, stepMs = 1000): Promise<void> {
  for (let passed = 0; passed < ms; passed += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await dbTurns(40);
  }
}

/** Pull a pending op due immediately and kick the engine (skip real backoff). */
export async function kickOpDue(
  h: OutboundHarness,
  clientId: string,
): Promise<void> {
  await h.db.pendingOps.where("clientId").equals(clientId).modify({
    nextAttemptAt: 0,
    status: "pending",
  });
  h.engine.processQueue();
}

/** Fault shapes SyncEngine sees from the Matrix/send-transport layer. */
export type NetworkFaultKind =
  | "timeout"
  | "abort"
  | "connection"
  | "rateLimit"
  | "http503";

export function networkFault(kind: NetworkFaultKind): Error {
  switch (kind) {
    case "timeout":
      return new Error("Send event timed out after 15000ms");
    case "abort": {
      const e = new DOMException("The operation was aborted.", "AbortError");
      return e as unknown as Error;
    }
    case "connection": {
      const e = new Error("fetch failed");
      e.name = "ConnectionError";
      return e;
    }
    case "rateLimit": {
      const e = Object.assign(new Error("Too Many Requests"), {
        name: "M_LIMIT_EXCEEDED",
        errcode: "M_LIMIT_EXCEEDED",
        httpStatus: 429,
        data: { error: "Too Many Requests", retry_after_ms: 1000 },
      });
      return e;
    }
    case "http503": {
      const e = Object.assign(new Error("Service Unavailable"), {
        errcode: "M_UNKNOWN",
        httpStatus: 503,
      });
      return e;
    }
  }
}

/**
 * Matrix send that fails `failCount` times with `kind`, then succeeds.
 * Use with kickOpDue between attempts to skip backoff wall-clock.
 */
export function flakySend(
  // Accept any Vitest Mock-like: implementation ignores Matrix send args.
  // Parameterized as `() => Promise<string>` so typed mocks
  // (`(roomId, content, clientId?) => …`) remain assignable (fewer params OK).
  mockSend: {
    mockImplementation: (fn: () => Promise<string>) => unknown;
  },
  kind: NetworkFaultKind,
  failCount: number,
  successEventId = "$flaky_ok",
): { calls: () => number } {
  let calls = 0;
  mockSend.mockImplementation(async () => {
    calls++;
    if (calls <= failCount) throw networkFault(kind);
    return successEventId;
  });
  return { calls: () => calls };
}
