// @vitest-environment happy-dom
/**
 * A bubble, its file and its queue job are saved in one transaction. With separate
 * commits, an app killed in between left a message that could never be sent.
 * Runs against a real Dexie database: the other send tests replace it with spies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { setActivePinia, createPinia } from "pinia";
import {
  createOutboundHarness, disposeSyncEngineHarness, seedRoom, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";

let h: OutboundHarness;
const server = vi.hoisted(() => ({ isReachable: true }));

vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  getChatDb: () => ({ db: h.db, messages: h.messages, rooms: h.rooms, syncEngine: h.engine }),
}));

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => ({
    isReady: () => server.isReachable,
    uploadContent: vi.fn(),
    sendEncryptedText: vi.fn(),
    setTyping: vi.fn(),
  })),
}));

vi.mock("@/entities/matrix/model/matrix-crypto", () => ({
  ENCRYPTION_REQUIRED_NO_KEYS: "ENCRYPTION_REQUIRED_NO_KEYS",
}));

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({
    address: "0xme",
    pcrypto: { rooms: {} },
  }),
}));

vi.mock("@/entities/chat", async () => {
  const actual = await vi.importActual<typeof import("@/entities/chat")>("@/entities/chat");
  return {
    ...actual,
    useChatStore: () => ({
      activeRoomId: "!room:server",
      messages: {},
      addMessage: vi.fn(),
      updateMessageContent: vi.fn(),
      updateMessageStatus: vi.fn(),
      updateMessageIdAndStatus: vi.fn(),
      removeMessage: vi.fn(),
      getDisplayName: vi.fn((id: string) => `user-${id}`),
      loadRoomMessages: vi.fn(),
    }),
  };
});

vi.mock("../use-file-download", () => ({
  getDecryptedBlobForMessage: vi.fn(),
  invalidateDownloadCache: vi.fn(),
}));

vi.mock("@/features/bug-report", () => ({
  useBugReport: () => ({ open: vi.fn() }),
}));

vi.mock("@/shared/lib/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/shared/lib/i18n", () => ({
  tRaw: (k: string) => k,
}));

vi.mock("@/shared/lib/connectivity", () => ({
  useConnectivity: () => ({ isOnline: { value: true } }),
}));

vi.mock("@/shared/lib/offline-queue", () => ({
  enqueue: vi.fn(),
  dequeue: vi.fn(),
  getQueue: vi.fn(() => []),
}));

vi.mock("./use-link-preview", () => ({
  detectUrl: vi.fn(() => null),
  fetchPreview: vi.fn(),
}));

import { useMessages } from "../use-messages";

const file = (name: string, type: string) => new File([new Uint8Array([1, 2, 3])], name, { type });
const counts = async () => [
  await h.db.messages.count(), await h.db.attachments.count(), await h.db.pendingOps.count(),
];

describe("outgoing attachments are saved whole or not at all", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    server.isReachable = true;
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    // Only the saving is tested here, not the upload
    vi.spyOn(h.engine as unknown as { processQueue: () => void }, "processQueue").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const sends: [string, () => Promise<boolean>][] = [
    ["file", () => useMessages().sendFile(file("a.pdf", "application/pdf"))],
    ["photo", () => useMessages().sendImage(file("p.gif", "image/gif"), { dimensions: { w: 1, h: 1 } })],
    ["video circle", () => useMessages().sendVideoCircle(file("c.mp4", "video/mp4"), { duration: 1 })],
  ];

  it.each(sends)("%s: bubble, file and job are all there", async (_name, send) => {
    expect(await send()).toBe(true);
    expect(await counts()).toEqual([1, 1, 1]);
    const [job] = await h.db.pendingOps.toArray();
    const [bubble] = await h.db.messages.toArray();
    expect(job.clientId).toBe(bubble.clientId);
  });

  it.each(sends)("%s: waits in the outbox while the chat server is not reachable", async (_name, send) => {
    server.isReachable = false;
    expect(await send()).toBe(true);
    expect(await counts()).toEqual([1, 1, 1]);
  });

  it.each(sends)("%s: nothing is left behind when the job cannot be saved", async (_name, send) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const enqueue = vi.spyOn(h.engine, "enqueue").mockRejectedValue(new Error("disk full"));
    expect(await send()).toBe(false);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await counts()).toEqual([0, 0, 0]);
  });
});
