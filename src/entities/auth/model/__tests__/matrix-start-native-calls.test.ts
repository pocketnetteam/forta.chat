// @vitest-environment happy-dom
/**
 * The real auth store on Android, at the first sign-in of an account: the mute
 * rules arrive with the first /sync, minutes later on a big account. The sign-in
 * screen and the wiring of calls waited for them, up to 30 s.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const h = vi.hoisted(() => {
  /** Stands in for a module nobody looks at here: every member is a function that resolves. */
  const soft = (own: Record<string, unknown> = {}) => new Proxy(own, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      return key === "then" ? undefined : () => Promise.resolve(undefined);
    },
  });
  const service = soft({
    client: { getAccessToken: () => "", getHomeserverUrl: () => "", getSyncToken: () => "" },
    error: false, isReady: () => true, getUserId: () => "@me:s", getAccountData: () => null, setHandlers: () => {},
  });
  return {
    soft, service, wireCalls: vi.fn(async () => {}), syncMutedRooms: vi.fn(() => new Promise(() => {})),
    appListeners: [] as Array<(state: { isActive: boolean }) => void>,
  };
});

vi.mock("@/shared/lib/platform", async (original) => ({ ...await original<object>(), isNative: true }));
vi.mock("@/shared/lib/push/push-service", () => ({ pushService: h.soft() }));
vi.mock("@/shared/lib/native-calls", () => ({ nativeCallBridge: { wire: h.wireCalls, reportIncomingCall: () => {} } }));
vi.mock("@/shared/lib/tor", () => ({ torService: { matrixBaseUrl: "" } }));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === "appStateChange") h.appListeners.push(listener);
      return { remove: async () => {} };
    },
  },
}));
vi.mock("@/features/video-calls/model/call-hangup-context", () => ({ installCallHangupContextProvider: () => {} }));
vi.mock("@/features/video-calls/model/audio-watchdog", () => ({ setupAudioWatchdog: async () => {} }));
vi.mock("@/features/video-calls/model/call-service", () => ({ useCallService: () => h.soft() }));
vi.mock("@/features/video-calls/model/call-tab-lock", () => ({ initCallTabLock: () => {}, destroyCallTabLock: () => {} }));
vi.mock("@/app/providers", () => ({ createAppInitializer: () => h.soft(), PocketnetInstanceConfigurator: h.soft() }));
vi.mock("@/app/providers/chat-scripts/config/pocketnetinstance", () => ({ PocketnetInstance: { options: { device: "d" } } }));
vi.mock("@/shared/lib/blockchain-ws", () => ({ blockchainWs: { start: () => {}, stop: () => {} } }));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => h.soft({ rooms: [], roomsInitialized: false, activeRoomId: null, syncMutedRoomsFromMatrix: h.syncMutedRooms }),
}));
vi.mock("@/entities/user/model", () => ({ useUserStore: () => h.soft({ users: {}, getUser: () => undefined }) }));
vi.mock("@/entities/call/model/call-store", () => ({ useCallStore: () => h.soft() }));
vi.mock("@/entities/channel/model/channel-store", () => ({ useChannelStore: () => h.soft() }));
vi.mock("@/entities/local-ai", () => ({ useLocalAiStore: () => h.soft() }));
vi.mock("@/entities/ai-chat", () => ({ useAiChatStore: () => h.soft() }));
vi.mock("@/shared/lib/media-cache", () => ({ initMediaCache: () => {}, clearMediaCache: async () => {}, closeMediaCache: () => {} }));
vi.mock("@/shared/lib/local-db", () => ({
  initChatDb: () => h.soft({ syncEngine: h.soft(), db: {}, rooms: h.soft() }), deleteChatDb: async () => {}, closeChatDb: () => {},
}));
vi.mock("../encryption-keys", () => ({ generateEncryptionKeys: () => [{ public: "p", private: "s" }], clearEncryptionKeysCache: () => {} }));
vi.mock("../key-pair", () => ({ createKeyPair: () => ({ publicKey: "p", privateKey: "s" }) }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => h.service,
  resetMatrixClientService: () => {},
  MatrixKit: class { isTetatetChat() { return true; } chatIsPublic() { return false; } },
  Pcrypto: class { rooms = {}; init() {} setHelpers() {} setBlock() {} async prepare() {} destroy() {} },
}));

import { useAuthStore } from "../stores";
import { BackgroundSyncManager } from "../background-sync";

beforeEach(() => {
  for (const m of ["log", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  h.appListeners.length = 0;
  localStorage.clear();
  localStorage.setItem("forta-chat:sessions", JSON.stringify([{ address: "me", privateKey: "a", addedAt: 1 }]));
  localStorage.setItem("forta-chat:activeAccount", JSON.stringify("me"));
  vi.stubGlobal("bitcoin", { crypto: { sha256: () => "00" } });
  vi.stubGlobal("POCKETNETINSTANCE", { user: { signature: () => null } });
  setActivePinia(createPinia());
});

it("signs in and wires calls before the mute rules have come with the first /sync", async () => {
  await useAuthStore().initMatrix();
  expect(h.syncMutedRooms).toHaveBeenCalledWith({ fromSdk: true });
  expect(h.wireCalls).toHaveBeenCalledTimes(1);
});

it("tells the poller of the other accounts when the app goes out of sight and comes back", async () => {
  const setAppState = vi.spyOn(BackgroundSyncManager.prototype, "setAppState");
  await useAuthStore().initMatrix();
  for (const isActive of [false, true]) for (const listener of h.appListeners) listener({ isActive });
  expect(setAppState.mock.calls).toEqual([[false], [true]]);
});
