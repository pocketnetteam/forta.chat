import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, deferred, disposeSyncEngineHarness, networkFault,
  seedRoom, sendTextViaQueue, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { EventWriter } from "../event-writer";
import { UserRepository } from "../user-repository";
import { MessageType } from "@/entities/chat/model/types";

type Content = Record<string, unknown> & {
  body?: string;
  "m.new_content"?: { body: string };
  "m.relates_to"?: { rel_type?: string; event_id?: string; "m.in_reply_to"?: { event_id: string } };
};
const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: Content, id: string) => Promise<string>>(),
  redactEvent: vi.fn<(room: string, id: string) => Promise<void>>(async () => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

describe("outbox — editing and answering a message that is still in it", () => {
  let h: OutboundHarness;
  let writer: EventWriter;

  beforeEach(async () => {
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    matrix.isReady.mockReset().mockReturnValue(true);
    matrix.redactEvent.mockClear();
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const op = (clientId: string) => h.db.pendingOps.where("clientId").equals(clientId).first();
  const row = (clientId: string) => h.messages.getByClientId(clientId);
  /** What the server gets: a text, or "event ID → new text" for an edit. */
  const sent = () => matrix.sendEncryptedText.mock.calls.map(([, content]) => {
    const relation = content["m.relates_to"];
    return relation?.rel_type === "m.replace" ? `${relation.event_id} → ${content["m.new_content"]?.body}` : content.body;
  });
  const outboxEmpty = () => vi.waitFor(async () => {
    await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
    void h.engine.processQueue();
    expect(await h.db.pendingOps.count()).toBe(0);
  }, { timeout: 3000, interval: 10 });
  /** The first attempt ends without an answer. */
  const sendUnanswered = async (content: string) => {
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("timeout"));
    const { clientId } = await sendTextViaQueue(h, content);
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "pending", retries: 1 }));
    return clientId;
  };

  it("a text edited while it waits goes out once, with the new words", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "pending", lastAttemptAt: expect.any(Number) }));
    expect(await writer.editUnsentMessage(clientId, "at six")).toBe(true);
    expect((await h.rooms.getRoom(DEFAULT_ROOM_ID))?.lastMessagePreview).toBe("at six");

    matrix.isReady.mockReturnValue(true);
    await outboxEmpty();
    expect(sent()).toEqual(["at six"]);
    expect(await row(clientId)).toMatchObject({ content: "at six", status: "synced" });
    expect((await row(clientId))?.edited).toBeUndefined(); // nobody has seen the first version
  });

  it("a text edited while the keys of its chat are being fetched goes out once, with the new words", async () => {
    const keys = deferred<void>();
    vi.spyOn(h.roomCrypto, "ensureMembers").mockReturnValueOnce(keys.promise);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await vi.waitFor(() => expect(h.roomCrypto.ensureMembers).toHaveBeenCalledOnce());
    expect(await writer.editUnsentMessage(clientId, "at six")).toBe(true);
    keys.resolve();
    await outboxEmpty();
    expect(sent()).toEqual(["at six"]);
  });

  it("a text edited after an attempt without an answer keeps its transaction, the edit follows", async () => {
    const clientId = await sendUnanswered("at five");
    expect(await writer.editUnsentMessage(clientId, "at six")).toBe(true);
    await outboxEmpty();
    expect(sent()).toEqual(["at five", "at five", `$${clientId} → at six`]);
    expect(matrix.sendEncryptedText.mock.calls.slice(0, 2).map(call => call[2])).toEqual([clientId, clientId]);
    expect(await row(clientId)).toMatchObject({ content: "at six", edited: true, status: "synced" });
  });

  it("a text edited while it is on its way is edited on arrival", async () => {
    const answer = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalled());
    await writer.editUnsentMessage(clientId, "at six");
    await writer.editUnsentMessage(clientId, "at seven");
    answer.resolve("$landed");
    await vi.waitFor(() => expect(sent()).toEqual(["at five", "$landed → at seven"]));
  });

  it("the edit goes out when only the echo says that the text had arrived", async () => {
    const clientId = await sendUnanswered("at five");
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "failed" });
    await writer.editUnsentMessage(clientId, "at six");
    await h.messages.rememberOwnEcho({
      eventId: "$landed", clientId, roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, senderMatrixId: "@me:server",
    });
    await vi.waitFor(() => expect(sent()).toEqual(["at five", "$landed → at six"]));
    expect(await row(clientId)).toMatchObject({ content: "at six" });
  });

  it("Retry on a failed text sends what it says now", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await h.db.pendingOps.where("clientId").equals(clientId).modify({ status: "failed" });
    await h.db.messages.where("clientId").equals(clientId).modify({ status: "failed" });
    await writer.editUnsentMessage(clientId, "at six");
    matrix.isReady.mockReturnValue(true);
    await h.engine.retryTextMessage(DEFAULT_ROOM_ID, clientId);
    await outboxEmpty();
    expect(sent()).toEqual(["at six"]);
  });

  it("a text edited and then deleted is only deleted", async () => {
    const answer = deferred<string>();
    matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalled());
    await writer.editUnsentMessage(clientId, "at six");
    await writer.deleteUnsentMessage(clientId, true);
    answer.resolve("$landed");
    await vi.waitFor(() => expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$landed"));
    expect(sent()).toEqual(["at five"]);
    expect(await writer.editUnsentMessage(clientId, "at seven")).toBe(false);
  });

  it("a call link keeps its hidden body, the edit follows", async () => {
    matrix.isReady.mockReturnValue(false);
    const link = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "Call me", type: MessageType.callLink,
    });
    await h.engine.enqueue("send_message", DEFAULT_ROOM_ID, { content: "{\"url\":\"https://call\"}" }, link.clientId);
    await writer.editUnsentMessage(link.clientId, "Call me now");
    matrix.isReady.mockReturnValue(true);
    await outboxEmpty();
    expect(sent()).toEqual(["{\"url\":\"https://call\"}", `$${link.clientId} → Call me now`]);
  });

  it("an edit that an older build queued by the local ID finds its message, or is dropped", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "at five");
    await h.engine.enqueue("edit_message", DEFAULT_ROOM_ID, { eventId: clientId, newContent: "at six" });
    await h.engine.enqueue("edit_message", DEFAULT_ROOM_ID, { eventId: crypto.randomUUID(), newContent: "lost" });
    matrix.isReady.mockReturnValue(true);
    await outboxEmpty();
    expect(sent()).toEqual(["at five", `$${clientId} → at six`]);
  });

  const reply = async (to: string) => {
    const answer = await h.messages.createLocal({
      roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, content: "answer",
      replyTo: { id: to, senderId: DEFAULT_SENDER, content: "question" },
    });
    await h.engine.enqueue("send_message", DEFAULT_ROOM_ID, { content: "answer", replyToEventId: to }, answer.clientId);
    return answer.clientId;
  };

  it("an answer to a waiting message quotes that message on the server and here", async () => {
    matrix.isReady.mockReturnValue(false);
    const { clientId } = await sendTextViaQueue(h, "question");
    const answer = await reply(clientId);
    matrix.isReady.mockReturnValue(true);
    await outboxEmpty();
    expect(sent()).toEqual(["question", "answer"]);
    expect(matrix.sendEncryptedText.mock.calls[1][1]["m.relates_to"]).toEqual({ "m.in_reply_to": { event_id: "$" + clientId } });
    expect((await row(answer))?.replyTo?.id).toBe("$" + clientId);
  });

  it("an answer to a message that was not delivered goes out as a plain text", async () => {
    matrix.sendEncryptedText.mockRejectedValueOnce(Object.assign(new Error("too large"), { errcode: "M_TOO_LARGE", httpStatus: 413 }));
    const { clientId } = await sendTextViaQueue(h, "question");
    await vi.waitFor(async () => expect(await op(clientId)).toMatchObject({ status: "failed" }));
    const answer = await reply(clientId);
    await vi.waitFor(async () => expect((await row(answer))?.status).toBe("synced"));
    expect(matrix.sendEncryptedText.mock.calls[1][1]).toEqual({ msgtype: "m.text", body: "answer" });
  });
});
