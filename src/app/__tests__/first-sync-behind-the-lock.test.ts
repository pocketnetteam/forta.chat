// @vitest-environment happy-dom
/**
 * What comes ahead of the first /sync (quick-start.ts) keeps to the rules of
 * hidden chats and of the PIN lock: in the list, the counters, notifications and
 * calls. The real SDK, MatrixClientService, chat store, Dexie and the way of a
 * call into the app against a simulated Synapse, on a virtual clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import type { MatrixCall } from "matrix-js-sdk-bastyon/lib/webrtc/call";
import {
  advance, freshPhone, muteConsole, settle, startApp, untilLoaded, useVirtualClock, type App,
} from "@/entities/matrix/model/__tests__/first-sync-harness";
import { CHATS, MY_ADDRESS, QuickServer } from "@/entities/matrix/model/__tests__/quick-start-server";

let app: App;
const h = vi.hoisted(() => ({ notify: vi.fn(), ring: vi.fn() }));
vi.mock("@/entities/matrix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/entities/matrix")>()),
  getMatrixClientService: () => app.service,
}));
vi.mock("@/shared/lib/notifications/web-notifier", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/lib/notifications/web-notifier")>()),
  notifyNewMessage: h.notify,
}));
vi.mock("@/features/video-calls/model/call-sounds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/video-calls/model/call-sounds")>()),
  playRingtone: h.ring,
}));

import { useAuthStore } from "@/entities/auth";
import { useCallStore } from "@/entities/call";
import { useChatStore } from "@/entities/chat";
import { MatrixKit } from "@/entities/matrix/model/matrix-kit";
import { useUserStore } from "@/entities/user";
import { handleIncomingCall } from "@/features/video-calls/model/call-incoming";
import { useCallIdentity } from "@/features/video-calls/model/use-call-identity";
import { setAppLocked } from "@/shared/lib/app-lock";
import { bindHiddenChats, hideChats } from "@/shared/lib/hidden-chats";
import { deleteChatDb, initChatDb } from "@/shared/lib/local-db";
import { WORK, seedAccounts, seedUnderSeparatePin } from "@/test-utils/locked-app";

/** As far as the SDK needs it to let a call ring. */
class FakePeerConnection extends EventTarget {
  signalingState = "stable";
  async setRemoteDescription(): Promise<void> {
    const stream = Object.assign(new EventTarget(), {
      id: "theirs", getTracks: () => [{ stop: () => undefined }], getAudioTracks: () => [], getVideoTracks: () => [],
    });
    this.dispatchEvent(Object.assign(new Event("track"), { track: {}, streams: [stream] }));
  }
  async addIceCandidate(): Promise<void> { /* nothing to connect */ }
  async getStats(): Promise<Map<string, unknown>> { return new Map(); }
  close(): void { this.signalingState = "closed"; }
}

const PEER_NAME = "Peter";
/** The newest chat, with two unread messages, one of the newest, and one from further down. */
const [NEWEST, RECENT, OLD] = ["!r39:hs", "!r36:hs", "!r3:hs"];

let server: QuickServer;
let store: ReturnType<typeof useChatStore>;
const ids = (rooms: { id: string }[]): string[] => rooms.map((room) => room.id);

/** Signs in, as stores.ts does; the first /sync takes two minutes. `hide` as the page has it by then. */
async function open(hide: () => void = () => undefined): Promise<void> {
  useVirtualClock();
  setActivePinia(createTestingPinia({ stubActions: false }));
  store = useChatStore();
  (useAuthStore() as { address: string | null }).address = MY_ADDRESS;
  useUserStore().setUser("PPeerAddress", { address: "PPeerAddress", name: PEER_NAME } as never);
  hide();
  const kit = initChatDb(MY_ADDRESS, async () => undefined, undefined, undefined, undefined, () => app.service.getUserId());
  server = new QuickServer();
  app = await startApp(server, (service) => {
    app = { service } as App;
    store.setHelpers(new MatrixKit(service), { rooms: {} } as never);
    store.setChatDbKit(kit);
    return {
      onFirstSyncProgress: (progress) => {
        store.setFirstSyncProgress(progress);
        if (progress.phase === "waiting") service.showNewestChats();
      },
      onNewestChats: (newest) => store.addNewestChats(newest),
      onSync: (state) => { if (state === "PREPARED" || state === "SYNCING") store.refreshRooms(state); },
      onTimeline: (event, room) => {
        const roomId = typeof room === "string" ? room : (room as { roomId: string }).roomId;
        store.markRoomChanged(roomId);
        if (store.roomsInitialized) void store.handleTimelineEvent(event, roomId);
      },
      onIncomingCall: (call) => { void handleIncomingCall(call as MatrixCall); },
    };
  });
}
/** The newest chats have come, the account has not. */
async function expectOnlyTheNewest(): Promise<void> {
  await advance(10_000);
  expect([app.loadedAtS(), store.rooms.length]).toEqual([null, 30]);
}
/** What the screen says of the call that rings. */
const ringing = () => {
  const call = useCallStore().activeCall;
  return call && { roomId: call.roomId, name: useCallIdentity().name.value, address: useCallIdentity().address.value };
};
const NEUTRAL = { body: "New message", fallbackTitle: "Forta Chat" };

beforeEach(() => {
  freshPhone();
  seedAccounts();
  muteConsole();
  vi.clearAllMocks();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
});
afterEach(async () => {
  store.cleanup();
  await deleteChatDb();
  app.service.destroy();
  await settle();
  setAppLocked(false);
  bindHiddenChats(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("while the first sync still runs", () => {
  it("an ordinary chat has a place in the list, a number, a name and a text", async () => {
    await open();
    await expectOnlyTheNewest();
    expect([ids(store.sortedRooms)[0], store.totalUnread]).toEqual([NEWEST, 2]);

    server.say(39, "hello");
    server.call(36, "open");
    await advance(3_000);
    expect(h.notify.mock.calls).toEqual([[expect.objectContaining({ roomId: NEWEST, title: "Chat 39", body: "Peter: hello" })]]);
    expect(ringing()).toEqual({ roomId: RECENT, name: PEER_NAME, address: "PPeerAddress" });
  });

  it("a hidden one is only in the folder, and says no more than that there is a message or a call", async () => {
    await open(() => {
      bindHiddenChats(MY_ADDRESS);
      hideChats([NEWEST, RECENT, OLD]);
    });
    await expectOnlyTheNewest();
    expect([store.sortedRooms.length, ids(store.hiddenRooms), store.totalUnread]).toEqual([28, [NEWEST, RECENT], 0]);

    server.say(39, "a secret");
    server.say(3, "another one"); // brings its chat ahead of the others
    server.call(36, "hidden");
    await advance(6_000);
    expect([store.sortedRooms.length, ids(store.hiddenRooms).sort(), store.totalUnread]).toEqual([28, [RECENT, NEWEST, OLD], 0]);
    expect(h.notify.mock.calls).toEqual([[{ roomId: NEWEST, ...NEUTRAL }]]);
    expect(ringing()).toEqual({ roomId: RECENT, name: "Forta Chat", address: "" });

    await untilLoaded(app);
    await advance(10_000);
    expect([store.sortedRooms.length, store.hiddenRooms.length, store.totalUnread]).toEqual([CHATS - 3, 3, 0]);
  });

  it("one that does not exist under the PIN is not there, and neither is its message or its call", async () => {
    await seedUnderSeparatePin([NEWEST, RECENT, OLD]);
    await open(() => bindHiddenChats(WORK.address));
    await expectOnlyTheNewest();
    server.say(39, "a secret");
    server.say(3, "another one");
    server.call(36, "absent");
    await advance(6_000);
    expect([store.sortedRooms.length, store.hiddenRooms, store.totalUnread]).toEqual([28, [], 0]);
    expect([h.notify.mock.calls, h.ring.mock.calls, ringing()]).toEqual([[], [], null]);

    await untilLoaded(app);
    await advance(10_000);
    expect([store.sortedRooms.length, store.hiddenRooms, store.totalUnread]).toEqual([CHATS - 3, [], 0]);
  });

  it("behind the lock messages and calls come without names and text, also those of the chat that was open", async () => {
    await open();
    await advance(1_000);
    store.setActiveRoom(NEWEST);
    setAppLocked(true); // before the newest chats are there
    await expectOnlyTheNewest();
    server.say(39, "hello");
    server.call(36, "locked");
    await advance(3_000);
    expect(h.notify.mock.calls).toEqual([[{ roomId: NEWEST, ...NEUTRAL }]]);
    expect(ringing()).toEqual({ roomId: RECENT, name: "Forta Chat", address: "" });
    setAppLocked(false);
    expect(ringing()?.name).toBe(PEER_NAME);
  });
});
