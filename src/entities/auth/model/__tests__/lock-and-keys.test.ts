// @vitest-environment happy-dom
/** The real auth store while the app is locked with a PIN: the private key is
 *  gone from memory, the account stays signed in, and what needs the key starts
 *  after unlocking. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

const h = vi.hoisted(() => {
  /** Stands in for a module nobody looks at here: every member is a function that resolves. */
  const soft = (own: Record<string, unknown> = {}) => new Proxy(own, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      return key === "then" ? undefined : () => Promise.resolve(undefined);
    },
  });
  return {
    soft,
    matrixStarts: 0,
    isReady: false,
    getKeyPair: null as null | (() => { privateKey: string }),
    clearDerivedKeys: vi.fn(),
    resumeSocket: vi.fn(),
  };
});

vi.mock("@/app/providers", () => ({
  createAppInitializer: () => h.soft(),
  PocketnetInstanceConfigurator: h.soft({
    setUserAddress: () => undefined,
    setUserGetKeyPairFc: (get: () => { privateKey: string }) => { h.getKeyPair = get; },
  }),
}));
vi.mock("@/app/providers/chat-scripts/config/pocketnetinstance", () => ({ PocketnetInstance: { options: { device: "d" } } }));
vi.mock("@/shared/lib/blockchain-ws", () => ({ blockchainWs: { start: () => {}, stop: () => {}, resume: h.resumeSocket } }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.soft({ rooms: [], roomsInitialized: false, activeRoomId: null }) }));
vi.mock("@/entities/user/model", () => ({ useUserStore: () => h.soft({ users: {}, getUser: () => undefined }) }));
vi.mock("@/entities/call/model/call-store", () => ({ useCallStore: () => h.soft() }));
vi.mock("@/entities/channel/model/channel-store", () => ({ useChannelStore: () => h.soft() }));
vi.mock("@/entities/local-ai", () => ({ useLocalAiStore: () => h.soft() }));
vi.mock("@/entities/ai-chat", () => ({ useAiChatStore: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-service", () => ({ useCallService: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-tab-lock", () => ({ initCallTabLock: () => {}, destroyCallTabLock: () => {} }));
vi.mock("@/shared/lib/cache/chat-cache", () => ({ deleteLegacyCache: () => {} }));
vi.mock("@/shared/lib/media-cache", () => ({ initMediaCache: () => {}, clearMediaCache: async () => {}, closeMediaCache: () => {} }));
vi.mock("@/shared/lib/local-db", () => ({
  initChatDb: () => h.soft({ syncEngine: { setOnline: () => {}, retryKeyFailures: async () => {} }, db: {}, rooms: h.soft() }),
  deleteChatDb: async () => {},
  closeChatDb: () => {},
}));
vi.mock("../encryption-keys", () => ({
  generateEncryptionKeys: () => [{ public: "p", private: "s" }],
  clearEncryptionKeysCache: h.clearDerivedKeys,
}));
vi.mock("../key-pair", () => ({ createKeyPair: (key: string) => ({ publicKey: "p", privateKey: key }) }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => h.soft({
    isReady: () => h.isReady,
    getUserId: () => "@me:s",
    getAccountData: () => null,
    error: false,
    client: { getAccessToken: () => "t", getHomeserverUrl: () => "https://hs", getSyncToken: () => "" },
    init: async () => { h.matrixStarts++; h.isReady = true; },
  }),
  resetMatrixClientService: () => {},
  MatrixKit: class { isTetatetChat() { return true; } chatIsPublic() { return false; } },
  Pcrypto: class { rooms = {}; init() {} setHelpers() {} setBlock() {} async prepare() {} destroy() {} },
}));

import { setAppLocked } from "@/shared/lib/app-lock";
import {
  MAIN_PIN,
  SEPARATE_PIN,
  TEST_ITERATIONS,
  TestStorage,
  resetVaultDisk,
  testAccount,
  type TestJournal,
} from "@/shared/lib/vault/__tests__/test-storage";
import { currentVault, setCurrentVault, vaultDisk } from "@/shared/lib/vault";
import { noDeviceKey } from "@/shared/lib/vault/device-key";
import { createVault } from "@/shared/lib/vault/migration";
import { Vault } from "@/shared/lib/vault/vault";
import { useAuthStore } from "../stores";

const [ANNA, WORK] = [testAccount(1), testAccount(2)];
let journal: TestJournal;

/** What the lock does with the store (features/app-lock). */
function lock(store: ReturnType<typeof useAuthStore>): void {
  setAppLocked(true);
  store.forgetKeysWhileLocked();
}
async function unlock(store: ReturnType<typeof useAuthStore>): Promise<void> {
  expect((await currentVault()!.unlock(MAIN_PIN)).ok).toBe(true);
  store.resumeAfterUnlock();
  setAppLocked(false);
}

beforeEach(async () => {
  for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  Object.assign(h, { matrixStarts: 0, isReady: false, getKeyPair: null });
  h.clearDerivedKeys.mockClear();
  h.resumeSocket.mockClear();
  localStorage.clear();
  journal = resetVaultDisk();
  localStorage.setItem("forta-chat:sessions", JSON.stringify([{ ...ANNA, addedAt: 1 }, { ...WORK, addedAt: 2 }]));
  localStorage.setItem("forta-chat:activeAccount", JSON.stringify(ANNA.address));
  await createVault(
    { pin: MAIN_PIN, disk: vaultDisk, devices: [noDeviceKey], iterations: TEST_ITERATIONS },
    setCurrentVault,
  );
  vi.stubGlobal("bitcoin", { crypto: { sha256: () => "00" }, payments: { p2pkh: () => ({ address: "PNew" }) } });
  vi.stubGlobal("POCKETNETINSTANCE", { user: { signature: () => null } });
  setActivePinia(createPinia());
});
afterEach(() => {
  setAppLocked(false);
  setCurrentVault(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the auth store while the app is locked", () => {
  it("has no key and stays signed in; the key is back after the PIN", async () => {
    const store = useAuthStore();
    await store.fetchUserInfo();
    expect([store.privateKey, h.getKeyPair!().privateKey]).toEqual([ANNA.privateKey, ANNA.privateKey]);

    lock(store);
    expect([store.address, store.privateKey, store.isAuthenticated]).toEqual([ANNA.address, null, true]);
    expect(JSON.stringify(store.sessions)).not.toContain(ANNA.privateKey);
    expect(h.clearDerivedKeys).toHaveBeenCalledOnce();
    // Whatever wants to sign something now is refused, not signed with an old copy.
    expect(() => h.getKeyPair!()).toThrow("locked");

    await unlock(store);
    expect([store.privateKey, h.getKeyPair!().privateKey]).toEqual([ANNA.privateKey, ANNA.privateKey]);
    expect(h.resumeSocket).toHaveBeenCalledOnce();
  });

  it("a Matrix start that comes while it is locked waits for the PIN instead of failing", async () => {
    const store = useAuthStore();
    lock(store);
    await store.initMatrix();
    expect([h.matrixStarts, store.matrixError]).toEqual([0, null]);
    await unlock(store);
    await vi.waitFor(() => expect(h.matrixStarts).toBe(1));
  });

  it("a registration keeps its key until it is done: it signs with it for minutes", async () => {
    const store = useAuthStore();
    store.registrationPending = true;
    await nextTick();
    lock(store);
    expect(store.privateKey).toBe(ANNA.privateKey);
    store.registrationPending = false;
    await nextTick();
    expect([store.privateKey, currentVault()!.state]).toEqual([null, "veiled"]);
  });

  it("an account that could not be stored is not signed in, and says why", async () => {
    vi.spyOn(currentVault()!, "flush").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
    const store = useAuthStore();
    const { error, data } = (await store.login("c".repeat(64))) as { error: string | null; data: unknown };
    expect([data, error]).toEqual([null, "The account could not be saved on this device. Free up some storage and try again."]);
    expect(store.sessions.map((s) => s.address)).toEqual([ANNA.address, WORK.address]);
  });
});

describe("signing out with a PIN set", () => {
  /** Whom the next start finds if the app is killed right now. */
  const killedNow = async (): Promise<string[]> => {
    const disk = new TestStorage(Object.entries({ ...localStorage }), journal.content);
    const vault = new Vault(disk.disk, () => noDeviceKey);
    expect((await vault.unlock(MAIN_PIN)).ok).toBe(true);
    return vault.accounts().map(({ address }) => address);
  };

  it("is over when the account is gone from the disk as well", async () => {
    const store = useAuthStore();
    await store.logout();
    expect(await killedNow()).toEqual([WORK.address]);
  });

  it("the same for an account that is not the open one", async () => {
    const store = useAuthStore();
    await store.removeAccount(WORK.address);
    expect(await killedNow()).toEqual([ANNA.address]);
  });
});

it("under the separate PIN the store knows one account and nothing of the other", async () => {
  await currentVault()!.setSeparatePin(MAIN_PIN, WORK.address, SEPARATE_PIN);
  const vault = new Vault(vaultDisk, () => noDeviceKey);
  await vault.unlock(SEPARATE_PIN);
  setCurrentVault(vault);
  const store = useAuthStore();
  expect([store.address, store.sessions.map((s) => s.address)]).toEqual([WORK.address, [WORK.address]]);
  expect(JSON.stringify(store.$state)).not.toContain(ANNA.address);
});
