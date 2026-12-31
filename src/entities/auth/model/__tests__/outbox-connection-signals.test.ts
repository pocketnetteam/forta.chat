// @vitest-environment happy-dom
/**
 * The real auth store with the real outbox (Dexie, SyncEngine) and the real
 * connectivity layer; only the Matrix client is simulated. Which signals bring
 * back messages that hang or failed because the chat server was out of reach?
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { createPinia, setActivePinia } from "pinia";

type SyncHandler = (state: string, info?: { fromCache?: boolean }) => void;

const h = vi.hoisted(() => {
  /** A module nobody looks at here: every member is a function that resolves. */
  const soft = (own: Record<string, unknown> = {}) => new Proxy(own, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      return key === "then" ? undefined : () => Promise.resolve(undefined);
    },
  });
  /** navigator.connection as Android WebView has it. */
  const connection = Object.assign(new EventTarget(), { type: "wifi", effectiveType: "4g" });
  Object.defineProperty(globalThis.navigator, "connection", { value: connection, configurable: true });

  const server = { isUp: true, accepted: [] as { body: unknown; txnId: string }[], attempts: 0 };
  const service = {
    onSync: undefined as unknown as SyncHandler,
    isLoggedIn: false,
    error: false,
    networkSwitches: 0,
    client: { getAccessToken: () => "token", getHomeserverUrl: () => "https://server", getSyncToken: () => "" },
    setCredentials() {},
    setHandlers(handlers: { onSync?: SyncHandler }) { if (handlers.onSync) service.onSync = handlers.onSync; },
    setTorProxyUrl() {},
    networkSwitched() { service.networkSwitches++; },
    getUserId: () => "@me:server",
    getAccountData: () => null,
    isReady: () => service.isLoggedIn, // stays true in an outage, like the real one
    async init() { service.isLoggedIn = true; },
    destroy() { service.isLoggedIn = false; },
    async sendEncryptedText(_room: string, content: { body: unknown }, txnId: string) {
      server.attempts++;
      if (!server.isUp) throw Object.assign(new Error("fetch failed"), { name: "ConnectionError" });
      server.accepted.push({ body: content.body, txnId });
      return `$${txnId}`;
    },
  };
  return { soft, connection, server, service };
});

vi.mock("@/app/providers", () => ({ createAppInitializer: () => h.soft(), PocketnetInstanceConfigurator: h.soft() }));
vi.mock("@/app/providers/chat-scripts/config/pocketnetinstance", () => ({ PocketnetInstance: { options: { device: "d" } } }));
vi.mock("@/shared/lib/blockchain-ws", () => ({ blockchainWs: { start: () => {}, stop: () => {} } }));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => h.soft({ rooms: [], roomsInitialized: false, activeRoomId: null, isRoomPublic: () => true }),
}));
vi.mock("@/entities/user/model", () => ({ useUserStore: () => h.soft({ users: {}, getUser: () => undefined }) }));
vi.mock("@/entities/call/model/call-store", () => ({ useCallStore: () => h.soft() }));
vi.mock("@/entities/channel/model/channel-store", () => ({ useChannelStore: () => h.soft() }));
vi.mock("@/entities/local-ai", () => ({ useLocalAiStore: () => h.soft() }));
vi.mock("@/entities/ai-chat", () => ({ useAiChatStore: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-service", () => ({ useCallService: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-tab-lock", () => ({ initCallTabLock: () => {}, destroyCallTabLock: () => {} }));
vi.mock("@/shared/lib/media-cache", () => ({ initMediaCache: () => {}, clearMediaCache: async () => {}, closeMediaCache: () => {} }));
vi.mock("../encryption-keys", () => ({ generateEncryptionKeys: () => [{ public: "p", private: "s" }], clearEncryptionKeysCache: () => {} }));
vi.mock("../key-pair", () => ({ createKeyPair: () => ({ publicKey: "p", privateKey: "s" }) }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => h.service,
  resetMatrixClientService: () => h.service.destroy(),
  MatrixKit: class { isTetatetChat() { return true; } chatIsPublic() { return false; } },
  Pcrypto: class { rooms = {}; init() {} setHelpers() {} setBlock() {} async prepare() {} destroy() {} },
}));

import { closeChatDb, getChatDb } from "@/shared/lib/local-db";
import { pass, useFakeClock } from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { useAuthStore } from "../stores";

const MIN = 60_000;
const ROOM = "!room:server";

describe("auth store — signals that bring back unsent messages", () => {
  beforeEach(async () => {
    for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    Object.assign(h.server, { isUp: true, accepted: [], attempts: 0 });
    localStorage.clear();
    localStorage.setItem("forta-chat:sessions", JSON.stringify([{ address: "me", privateKey: "a", addedAt: 1 }]));
    localStorage.setItem("forta-chat:activeAccount", JSON.stringify("me"));
    vi.stubGlobal("bitcoin", { crypto: { sha256: () => "00" } });
    vi.stubGlobal("POCKETNETINSTANCE", { user: { signature: () => null } });
    setActivePinia(createPinia());

    const store = useAuthStore();
    await store.initMatrix();
    await vi.waitFor(() => expect(store.matrixReady).toBe(true));
    h.service.onSync("PREPARED", { fromCache: false });
    h.service.onSync("SYNCING", { fromCache: false });
    changeConnection("wifi");
    h.service.networkSwitches = 0;
    useFakeClock();
    await pass(1000, 100);
  });
  afterEach(async () => {
    vi.useRealTimers();
    const { db } = getChatDb();
    closeChatDb();
    await db.delete();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const type = async (content: string) => {
    const { messages, syncEngine } = getChatDb();
    const { clientId } = await messages.createLocal({ roomId: ROOM, senderId: "me", content });
    await syncEngine.enqueue("send_message", ROOM, { content }, clientId);
    return clientId;
  };
  const status = async (clientId: string) => (await getChatDb().messages.getByClientId(clientId))?.status;
  const changeConnection = (type: "wifi" | "cellular") => {
    h.connection.type = type;
    h.connection.dispatchEvent(new Event("change"));
  };

  it("the server was away for five minutes while the phone stayed online: everything leaves when /sync works again", async () => {
    h.server.isUp = false;
    const first = await type("one");
    await pass(3 * MIN);
    expect(await status(first)).toBe("failed"); // before /sync notices anything
    h.service.onSync("RECONNECTING");
    const second = await type("two");
    await pass(2 * MIN);
    h.service.onSync("ERROR");

    h.server.isUp = true;
    h.service.onSync("CATCHUP"); // the SDK never goes straight from ERROR to SYNCING
    h.service.onSync("SYNCING");
    await pass(2000, 100);
    expect(h.server.accepted).toEqual([{ body: "one", txnId: first }, { body: "two", txnId: second }]);
    expect([await status(first), await status(second)]).toEqual(["synced", "synced"]);
  });

  it("a direct change from Wi-Fi to mobile data sends what failed on the Wi-Fi", async () => {
    h.server.isUp = false;
    const clientId = await type("one");
    await pass(3 * MIN);
    expect(await status(clientId)).toBe("failed");

    h.server.isUp = true;
    changeConnection("cellular");
    await pass(2000, 100);
    expect(h.service.networkSwitches).toBe(1);
    expect(h.server.accepted).toEqual([{ body: "one", txnId: clientId }]);
    expect(await status(clientId)).toBe("synced");
  });

  it("all signals together still send one copy", async () => {
    h.server.isUp = false;
    const clientId = await type("one");
    await pass(3 * MIN);
    h.service.onSync("RECONNECTING");
    h.server.isUp = true;
    changeConnection("cellular");
    h.service.onSync("SYNCING");
    window.dispatchEvent(new Event("online"));
    h.service.onSync("SYNCING");
    await pass(2000, 100);
    expect(h.server.accepted).toEqual([{ body: "one", txnId: clientId }]);
  });
});
