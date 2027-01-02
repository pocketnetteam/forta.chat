// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, seedRoom, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { MessageType } from "@/entities/chat/model/types";
import { parseCallLinkBody } from "@/shared/lib/call-link";
import { sendCallLink } from "../send-call-link";

let h: OutboundHarness;
const matrix = vi.hoisted(() => ({
  ready: true,
  isReady: () => matrix.ready,
  sendEncryptedText: vi.fn<(room: string, content: { body: string }, id: string) => Promise<string>>(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));
vi.mock("@/entities/matrix/model/matrix-client", () => ({ getMatrixClientService: () => matrix }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: DEFAULT_SENDER }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/open-external-url", () => ({ openExternalUrl: vi.fn() }));
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  describeSendError: String,
  getChatDb: () => ({ db: h.db, syncEngine: h.engine, messages: h.messages, rooms: h.rooms }),
}));

const provider = { id: 1, label: "Team room", urlTemplate: "https://meet.example/team" } as never;

describe("sendCallLink", () => {
  beforeEach(async () => {
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    matrix.ready = true;
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    toast.mockClear();
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  /** The links the other side can open. */
  const sentLinks = () => matrix.sendEncryptedText.mock.calls.map(([, content]) => parseCallLinkBody(content.body)?.url);
  const outboxEmpty = () => vi.waitFor(async () => {
    await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
    void h.engine.processQueue();
    expect(await h.db.pendingOps.count()).toBe(0);
  }, { timeout: 3000, interval: 10 });

  it("waits in the outbox while the chat server is not reachable, and sends the link", async () => {
    matrix.ready = false;
    expect(await sendCallLink(DEFAULT_ROOM_ID, provider)).toBe(true);
    expect((await h.db.messages.toArray())[0]).toMatchObject({ type: MessageType.callLink, status: "pending" });
    matrix.ready = true;
    await outboxEmpty();
    expect(sentLinks()).toEqual(["https://meet.example/team"]);
  });

  it("Retry on a card that an older build saved without a job sends the link, not its title", async () => {
    const card = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "📞 Team room", type: MessageType.callLink,
      callLinkInfo: { url: "https://meet.example/team", label: "Team room" },
    });
    await h.db.messages.update(card.localId!, { status: "failed" });
    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, card.clientId);
    await outboxEmpty();
    expect(sentLinks()).toEqual(["https://meet.example/team"]);
  });

  it("leaves no card without a job, and says so, when the link cannot be saved", async () => {
    vi.spyOn(h.engine, "enqueue").mockRejectedValue(new Error("disk full"));
    expect(await sendCallLink(DEFAULT_ROOM_ID, provider)).toBe(false);
    expect(await h.db.messages.count()).toBe(0);
    expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
  });
});
