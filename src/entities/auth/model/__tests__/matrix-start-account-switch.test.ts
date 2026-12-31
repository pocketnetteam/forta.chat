// @vitest-environment happy-dom
/**
 * The real auth store: the account is switched while the Matrix start of the
 * account before is still waiting for its server. What that start was going to
 * do (tokens, encryption, local database, error text) must not hit the new one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const h = vi.hoisted(() => {
  /** Stands in for a module nobody looks at here: every member is a function that resolves. */
  const soft = (own: Record<string, unknown> = {}) => new Proxy(own, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      return key === "then" ? undefined : () => Promise.resolve(undefined);
    },
  });
  const services: FakeService[] = [];
  class FakeService {
    creds: { address: string } | null = null;
    inits = 0;
    ready = false;
    error: string | false = false;
    client: Record<string, unknown> | null = null;
    answerLogin!: () => void;
    login = new Promise<void>((r) => { this.answerLogin = r; });
    constructor() { services.push(this); }
    setCredentials(c: { address: string }) { this.creds = c; }
    setHandlers() {}
    setTorProxyUrl() {}
    networkSwitched() {}
    getUserId() { return this.creds ? `@${this.creds.address}:s` : null; }
    getAccountData() { return null; }
    isReady() { return this.ready; }
    async init() {
      this.inits++;
      await this.login;
      this.client = {
        getAccessToken: () => `token-of-${this.creds!.address}`, getHomeserverUrl: () => "https://hs", getSyncToken: () => "",
      };
      this.ready = true;
    }
    destroy() { this.ready = false; this.client = null; }
  }
  return { soft, services, FakeService, current: { service: null as FakeService | null }, databases: [] as string[] };
});

vi.mock("@/app/providers", () => ({ createAppInitializer: () => h.soft(), PocketnetInstanceConfigurator: h.soft() }));
vi.mock("@/app/providers/chat-scripts/config/pocketnetinstance", () => ({ PocketnetInstance: { options: { device: "d" } } }));
vi.mock("@/shared/lib/blockchain-ws", () => ({ blockchainWs: { start: () => {}, stop: () => {} } }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.soft({ rooms: [], roomsInitialized: false, activeRoomId: null }) }));
vi.mock("@/entities/user/model", () => ({ useUserStore: () => h.soft({ users: {}, getUser: () => undefined }) }));
vi.mock("@/entities/call/model/call-store", () => ({ useCallStore: () => h.soft() }));
vi.mock("@/entities/channel/model/channel-store", () => ({ useChannelStore: () => h.soft() }));
vi.mock("@/entities/local-ai", () => ({ useLocalAiStore: () => h.soft() }));
vi.mock("@/entities/ai-chat", () => ({ useAiChatStore: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-service", () => ({ useCallService: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-tab-lock", () => ({ initCallTabLock: () => {}, destroyCallTabLock: () => {} }));
vi.mock("@/shared/lib/media-cache", () => ({ initMediaCache: () => {}, clearMediaCache: async () => {}, closeMediaCache: () => {} }));
vi.mock("@/shared/lib/local-db", () => ({
  initChatDb: (address: string) => {
    h.databases.push(address);
    return h.soft({ syncEngine: { setOnline: () => {}, retryKeyFailures: async () => {} }, db: {}, rooms: h.soft() });
  },
  deleteChatDb: async () => {},
  closeChatDb: () => {},
}));
vi.mock("../encryption-keys", () => ({ generateEncryptionKeys: () => [{ public: "p", private: "s" }], clearEncryptionKeysCache: () => {} }));
vi.mock("../key-pair", () => ({ createKeyPair: () => ({ publicKey: "p", privateKey: "s" }) }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => (h.current.service ??= new h.FakeService()),
  resetMatrixClientService: () => { h.current.service?.destroy(); h.current.service = null; },
  MatrixKit: class { isTetatetChat() { return true; } chatIsPublic() { return false; } },
  Pcrypto: class { rooms = {}; init() {} setHelpers() {} setBlock() {} async prepare() {} destroy() {} },
}));

import { useAuthStore } from "../stores";

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("account switch while the Matrix start of the account before is running", () => {
  beforeEach(() => {
    for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    localStorage.clear();
    localStorage.setItem("forta-chat:sessions", JSON.stringify([
      { address: "accountA", privateKey: "a", addedAt: 1 }, { address: "accountB", privateKey: "b", addedAt: 2 },
    ]));
    localStorage.setItem("forta-chat:activeAccount", JSON.stringify("accountA"));
    vi.stubGlobal("bitcoin", { crypto: { sha256: () => "00" } });
    vi.stubGlobal("POCKETNETINSTANCE", { user: { signature: () => null } });
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the new account gets its own client, and nothing from the old start", async () => {
    const store = useAuthStore();
    void store.initMatrix();
    await wait();
    const [ofA] = h.services;
    expect(ofA.creds?.address).toBe("accountA");

    const switching = store.switchAccount("accountB");
    await vi.waitFor(() => expect(h.services.at(-1)?.creds?.address).toBe("accountB"));
    const ofB = h.services.at(-1)!;
    ofA.answerLogin(); // only now
    await wait();
    expect(store.matrixReady).toBe(false);
    ofB.answerLogin();
    await switching;
    await vi.waitFor(() => expect(store.matrixReady).toBe(true));

    expect(h.current.service).toBe(ofB);
    expect(ofA.inits).toBe(1);
    expect(h.databases).toEqual(["accountA", "accountB"]);
    const sessions = JSON.parse(localStorage.getItem("forta-chat:sessions")!) as { address: string; accessToken?: string }[];
    expect(Object.fromEntries(sessions.map((s) => [s.address, s.accessToken]))).toEqual({ accountB: "token-of-accountB" });
  });
});
