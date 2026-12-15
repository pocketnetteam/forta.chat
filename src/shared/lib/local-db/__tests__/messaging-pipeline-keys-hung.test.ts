// @vitest-environment happy-dom
/**
 * Runtime coverage for the top residual send failure: hung Pocketnet
 * getusersinfo / getuserprofile.
 *
 * Device symptom (manual-verification §«Отправка и ключи…»):
 *   send stuck or keys banner; Retry must start a *new* RPC; soft-wait must
 *   not burn SyncEngine retries or leak plaintext while keys are down.
 *
 * Layer A — real PcryptoRoom + withTimeout (fake timers advance the 45 s
 *   GETUSERSINFO ceiling).
 * Layer B — that room wired into SyncEngine: soft-wait → user Retry → encrypt.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import "fake-indexeddb/auto";

import { Pcrypto } from "@/entities/matrix/model/matrix-crypto";
import {
  installBitcoinEcc,
  makeUser,
  FakeRoomState,
  type TestUser,
} from "@/entities/matrix/model/__tests__/pcrypto-harness";
import {
  createOutboundHarness,
  disposeSyncEngineHarness,
  kickOpDue,
  seedRoom,
  sendTextViaQueue,
  waitTicks,
  waitUntilMessageStatus,
  waitUntilOpGone,
  DEFAULT_ROOM_ID,
  type OutboundHarness,
} from "./sync-engine-test-helpers";

const GETUSERSINFO_TIMEOUT_MS = 45_000;

const mockMatrix = {
  sendEncryptedText: vi.fn<
    (roomId: string, content: unknown, clientId?: string) => Promise<string>
  >(async () => "$server_event_id"),
  sendText: vi.fn<(roomId: string, body: string, clientId?: string) => Promise<string>>(
    async () => "$server_event_id",
  ),
  isReady: vi.fn(() => true),
};

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => mockMatrix,
}));

vi.mock("@/shared/lib/crypto-worker/bridge", () => ({
  isCryptoWorkerSupported: () => false,
  isWorkerInfraError: () => false,
  workerDecrypt: vi.fn(),
  workerEncrypt: vi.fn(),
  workerDecryptFile: vi.fn(),
  terminateCryptoWorker: vi.fn(),
}));

vi.mock("@/shared/lib/matrix/chat-storage", async () => {
  const { createMemoryChatStorage } = await import(
    "../../../../entities/matrix/model/__tests__/memory-chat-storage"
  );
  return { createChatStorage: async () => createMemoryChatStorage() };
});

beforeAll(() => {
  installBitcoinEcc();
});

type CryptoUserInfo = { id: string; keys: string[]; source: { id: number } };

function everyoneInfo(everyone: TestUser[]): CryptoUserInfo[] {
  return everyone.map((u) => ({
    id: u.id,
    keys: u.publics,
    source: { id: u.sourceId },
  }));
}

/** Alice's 1:1 room whose getUsersInfo can hang, reject, or return keys. */
async function hungKeyRoom(opts: {
  getUsersInfo: (
    ids: string[],
    options?: { forceUpdate?: boolean },
  ) => Promise<CryptoUserInfo[]>;
}) {
  const alice = makeUser("aaaa01", 20);
  const bob = makeUser("bbbb02", 10);
  const everyone = [alice, bob];
  const state = new FakeRoomState();
  state.join(alice.id, 1000);
  state.join(bob.id, 2000);

  const chat: Record<string, unknown> = {
    roomId: DEFAULT_ROOM_ID,
    client: { sendStateEvent: async () => ({}) },
    getJoinedMemberCount: () => 2,
    currentState: {
      getStateEvents: (type: string) =>
        type === "m.room.member"
          ? state.members
          : type === "m.room.encryption"
            ? state.encryption
            : [],
    },
    oldState: { getStateEvents: () => [] },
  };

  const pcrypto = new Pcrypto();
  pcrypto.init({
    userinfo: { id: alice.id, keys: alice.publics },
    private: alice.privates.map((p, i) => ({
      pair: null,
      public: alice.publics[i],
      private: p,
    })),
  });
  pcrypto.setHelpers({
    getUsersInfo: opts.getUsersInfo,
    isTetatetChat: () => true,
    isChatPublic: () => false,
    matrixId: (id) => `@${id}:server`,
  });
  pcrypto.currentblock = { height: 1000 };
  await pcrypto.prepare();

  return { alice, bob, everyone, pcrypto, chat, state };
}

// ---------------------------------------------------------------------------
// A — real Pcrypto getusersinfo hang + Retry
// ---------------------------------------------------------------------------

describe("hung getusersinfo — Pcrypto timeout + Retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a hung RPC times out; keysLoadState is failed; encrypt stays blocked", async () => {
    vi.useFakeTimers();
    const getUsersInfo = vi.fn(
      () => new Promise<CryptoUserInfo[]>(() => { /* never settles */ }),
    );
    const { pcrypto, chat } = await hungKeyRoom({ getUsersInfo });

    const roomPromise = pcrypto.addRoom(chat);
    await vi.advanceTimersByTimeAsync(GETUSERSINFO_TIMEOUT_MS);
    const room = await roomPromise;

    expect(getUsersInfo).toHaveBeenCalled();
    expect(room.getKeysLoadState?.()).toBe("failed");
    expect(room.canBeEncrypt()).toBe(false);
    expect(room.requiresEncryption()).toBe(true);

    // ensureMembers re-enters getusersinfo; another hung RPC must also time out
    // and surface "participant keys not loaded" (SyncEngine soft-waits on that).
    // Attach the assertion before advancing timers so the rejection is not
    // briefly unhandled under fake timers.
    const ensurePromise = room.ensureMembers!();
    const ensureAssert = expect(ensurePromise).rejects.toThrow(/participant keys not loaded/);
    await vi.advanceTimersByTimeAsync(GETUSERSINFO_TIMEOUT_MS);
    await ensureAssert;
  });

  it("Retry prepare(true) starts a fresh RPC and unlocks canBeEncrypt", async () => {
    vi.useFakeTimers();
    let hang = true;
    let calls = 0;
    let lastForceUpdate: boolean | undefined;

    const { pcrypto, chat, everyone } = await hungKeyRoom({
      getUsersInfo: async (_ids, options) => {
        calls++;
        lastForceUpdate = options?.forceUpdate;
        if (hang) return new Promise(() => { /* hung node */ });
        return everyoneInfo(everyone);
      },
    });

    const roomPromise = pcrypto.addRoom(chat);
    await vi.advanceTimersByTimeAsync(GETUSERSINFO_TIMEOUT_MS);
    const room = await roomPromise;
    expect(room.getKeysLoadState?.()).toBe("failed");
    expect(calls).toBe(1);
    // First open is unforced.
    expect(lastForceUpdate).toBeFalsy();

    hang = false;
    // User taps Retry on the keys banner → prepare(true).
    const retryPromise = room.prepare(true);
    await vi.advanceTimersByTimeAsync(0);
    await retryPromise;

    expect(calls).toBe(2);
    expect(lastForceUpdate).toBe(true);
    expect(room.getKeysLoadState?.()).toBe("loaded");
    expect(room.canBeEncrypt()).toBe(true);

    const encrypted = await room.encryptEvent("after retry");
    expect(encrypted.msgtype).toBe("m.encrypted");
  });
});

// ---------------------------------------------------------------------------
// B — SyncEngine soft-wait while keys failed, then Retry unlocks send
// ---------------------------------------------------------------------------

describe("hung keys — SyncEngine soft-wait then Retry unlocks send", () => {
  let h: OutboundHarness;
  let hangKeys: boolean;
  let room: Awaited<ReturnType<Pcrypto["addRoom"]>>;

  beforeEach(async () => {
    mockMatrix.sendEncryptedText.mockReset();
    mockMatrix.sendEncryptedText.mockImplementation(async () => "$server_event_id");
    mockMatrix.isReady.mockReset();
    mockMatrix.isReady.mockReturnValue(true);

    hangKeys = true;
    const { pcrypto, chat, everyone } = await hungKeyRoom({
      // Fast reject mimics the post-timeout catch path (dead node still down)
      // without sitting on the 45 s ceiling inside SyncEngine ticks.
      getUsersInfo: async (_ids, options) => {
        if (hangKeys) {
          throw new Error(
            options?.forceUpdate
              ? "getusersinfo timed out after 45000ms (forced)"
              : "getusersinfo timed out after 45000ms",
          );
        }
        return everyoneInfo(everyone);
      },
    });
    room = await pcrypto.addRoom(chat);
    expect(room.getKeysLoadState?.()).toBe("failed");
    expect(room.canBeEncrypt()).toBe(false);

    h = createOutboundHarness();
    // Hand SyncEngine the real room instead of a crypto preset stub.
    h.getRoomCrypto.mockImplementation(async () => room);
    await h.db.open();
    await seedRoom(h.db);
  });

  afterEach(async () => {
    await disposeSyncEngineHarness(h);
  });

  it("soft-waits without burning retries or shipping plaintext while keys failed", async () => {
    const local = await sendTextViaQueue(h, "secret while keys down", { maxRetries: 5 });

    await waitTicks(25);

    expect(mockMatrix.sendEncryptedText).not.toHaveBeenCalled();
    const op = await h.db.pendingOps.where("clientId").equals(local.clientId).first();
    expect(op?.status).toBe("pending");
    expect(op?.retries).toBe(0);
    const msg = await h.db.messages.where("clientId").equals(local.clientId).first();
    expect(msg?.status).toBe("pending");
  });

  it("after Retry (prepare true) the queued send encrypts and delivers", async () => {
    const local = await sendTextViaQueue(h, "deliver after retry", { maxRetries: 5 });
    await waitTicks(20);
    expect(mockMatrix.sendEncryptedText).not.toHaveBeenCalled();

    // User Retry on the keys banner.
    hangKeys = false;
    await room.prepare(true);
    expect(room.canBeEncrypt()).toBe(true);

    await kickOpDue(h, local.clientId);
    await waitUntilOpGone(h.db, local.clientId);
    await waitUntilMessageStatus(h.db, local.clientId, "synced");

    expect(mockMatrix.sendEncryptedText).toHaveBeenCalledTimes(1);
    const sent = mockMatrix.sendEncryptedText.mock.calls[0][1] as Record<string, unknown>;
    expect(sent.msgtype).toBe("m.encrypted");
    expect(sent).not.toMatchObject({ msgtype: "m.text", body: "deliver after retry" });
  });
});
