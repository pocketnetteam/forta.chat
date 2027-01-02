// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness,
  seedRoom, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { DUPLICATE_TEXT_MIN_AGE_MS } from "@/shared/lib/local-db/sync-engine";
import { useMessages } from "../use-messages";

let h: OutboundHarness;
const question = { id: "$question", senderId: "peer", content: "When?" };
const chat = vi.hoisted(() => ({ activeRoomId: "", replyingTo: null as unknown }));
vi.mock("@/entities/chat", async () => ({
  ...await vi.importActual<typeof import("@/entities/chat/model/types")>("@/entities/chat/model/types"),
  useChatStore: () => chat,
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: DEFAULT_SENDER }) }));
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => ({ isReady: () => false }) }));
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline: { value: false } }) }));
vi.mock("../use-file-download", () => ({}));
vi.mock("../send-error-bus", () => ({ reportSendError: vi.fn() }));
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  getChatDb: () => ({ db: h.db, syncEngine: h.engine, messages: h.messages }),
}));

describe("outgoing messages before Matrix reconnects", () => {
  let scope: ReturnType<typeof effectScope>;
  const recording = () => new File(["voice"], "voice.webm", { type: "audio/webm" });
  beforeEach(async () => {
    scope = effectScope();
    Object.assign(chat, { activeRoomId: DEFAULT_ROOM_ID, replyingTo: null });
    h = createOutboundHarness();
    h.engine.setOnline(false);
    await h.db.open();
    await seedRoom(h.db);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });
  afterEach(async () => {
    scope.stop();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  it("persists a recording and the following text in order while Matrix is not ready", async () => {
    const { sendMessage, sendAudio } = scope.run(useMessages)!;
    expect(await sendAudio(recording(), { duration: 15 })).toBe(true);
    expect(await sendMessage("next")).toBe(true);
    const ops = await h.db.pendingOps.toArray();
    expect(ops.map(op => op.type)).toEqual(["send_file", "send_message"]);
    const rows = await h.db.messages.toArray();
    expect(ops.map(op => op.clientId)).toEqual(rows.map(row => row.clientId));
    expect(await h.db.attachments.toCollection().first()).toMatchObject({
      messageLocalId: rows[0].localId, id: ops[0].payload.attachmentId, size: 5,
    });
  });

  it.each(["text", "reply", "voice"])("rolls back the %s bubble and preview when enqueue fails", async kind => {
    const { sendMessage, sendReply, sendAudio } = scope.run(useMessages)!;
    const before = await h.db.rooms.get(DEFAULT_ROOM_ID);
    if (kind === "reply") chat.replyingTo = question;
    vi.spyOn(h.engine, "enqueue").mockRejectedValueOnce(new Error("quota"));
    const send = kind === "voice" ? sendAudio(recording()) : kind === "reply" ? sendReply("keep draft") : sendMessage("keep draft");
    expect(await send).toBe(false);
    if (kind === "reply") expect(chat.replyingTo).toBe(question);
    expect(h.engine.enqueue).toHaveBeenCalledOnce();
    expect(await h.db.messages.count()).toBe(0);
    expect(await h.db.attachments.count()).toBe(0);
    expect(await h.db.pendingOps.count()).toBe(0);
    expect(await h.db.rooms.get(DEFAULT_ROOM_ID)).toEqual(before);
    if (kind === "voice") expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:voice");
  });

  it("queues a reply once when it is typed again because the first copy hangs", async () => {
    const { sendReply } = scope.run(useMessages)!;
    for (let i = 0; i < 2; i++) {
      chat.replyingTo = question;
      expect(await sendReply("At five")).toBe(true);
      expect(chat.replyingTo).toBeNull();
      await h.db.pendingOps.toCollection().modify(op => { op.createdAt -= DUPLICATE_TEXT_MIN_AGE_MS; });
    }
    expect(await h.db.messages.count()).toBe(1);
    expect((await h.db.pendingOps.toArray()).map(op => op.payload)).toEqual([{ content: "At five", replyToEventId: "$question" }]);
  });

  it("leaves a reply begun in another chat alone when the sent one is saved", async () => {
    const { sendReply } = scope.run(useMessages)!;
    chat.replyingTo = question;
    const sending = sendReply("At five");
    const other = { id: "$other", senderId: "peer", content: "Lunch?" };
    Object.assign(chat, { activeRoomId: "!other:server", replyingTo: other });
    expect(await sending).toBe(true);
    expect(chat.replyingTo).toBe(other);
    expect((await h.db.pendingOps.toArray()).map(op => op.roomId)).toEqual([DEFAULT_ROOM_ID]);
  });
});
