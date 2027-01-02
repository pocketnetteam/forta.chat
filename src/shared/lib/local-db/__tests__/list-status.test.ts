import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, DEFAULT_ROOM_ID as ROOM, DEFAULT_SENDER as ME, deferred, disposeSyncEngineHarness,
  networkFault, seedRoom, sendTextViaQueue, type OutboundHarness,
} from "./sync-engine-test-helpers";
import { EventWriter, type ParsedMessage } from "../event-writer";
import { localToMessage } from "../mappers";
import { SyncEngine } from "../sync-engine";
import { UserRepository } from "../user-repository";
import { buildLastMessage } from "@/entities/chat/lib/last-message-builder";
import { MessageType } from "@/entities/chat/model/types";
import type { LocalMessage } from "../schema";

const matrix = {
  isReady: vi.fn(() => true),
  sendEncryptedText: vi.fn<(room: string, content: unknown, id: string) => Promise<string>>(),
  redactEvent: vi.fn(async () => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const MINUTE = 60_000;
const NOON = Date.UTC(2026, 11, 31, 12);

// The chat list shows a copy of one message. Whatever happens to the message has to happen to the copy.
describe("chat list — an entry has the state its message has in the open chat", () => {
  let h: OutboundHarness;
  let writer: EventWriter;
  /** How far the phone's clock is ahead of the server's. */
  let ahead = 0;
  const serverNow = () => Date.now() - ahead;

  const start = async (phoneIsAhead: number) => {
    ahead = phoneIsAhead;
    vi.setSystemTime(NOON + ahead);
    await receive("$before", "earlier", NOON - MINUTE);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    matrix.isReady.mockReset().mockReturnValue(true);
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
    await start(0);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const room = async () => (await h.rooms.getRoom(ROOM))!;
  const parsed = (eventId: string, content: string, timestamp: number, extra: Partial<ParsedMessage> = {}): ParsedMessage =>
    ({ eventId, content, timestamp, roomId: ROOM, senderId: "peer", type: MessageType.text, ...extra });
  /** What the server makes of a message of mine. */
  const copyOf = (local: LocalMessage, eventId: string, arrived: number) =>
    parsed(eventId, local.content, arrived, { senderId: ME, clientId: local.clientId });
  /** A message comes with /sync. */
  const receive = (eventId: string, content: string, timestamp = serverNow(), extra: Partial<ParsedMessage> = {}) =>
    writer.writeMessage(parsed(eventId, content, timestamp, extra), ME, null);
  const receiveAtOnce = async (messages: ParsedMessage[]) => {
    writer.enableBatching();
    for (const message of messages) await writer.writeMessageBuffered(message, ME, null);
    await writer.disposeBuffer();
  };
  const passTime = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

  /** The newest bubble of the open chat, and the entry of the chat in the list. */
  const shown = async () => {
    const stored = await room();
    const bubble = localToMessage((await h.messages.getMessages(ROOM)).at(-1)!, stored.lastReadOutboundTs, ME);
    const entry = buildLastMessage(stored);
    return { chat: `${bubble.content} (${bubble.status})`, list: entry && `${entry.content} (${entry.status})` };
  };
  const expectShown = async (text: string) => expect(await shown()).toEqual({ chat: text, list: text });

  /** The list is refreshed from the SDK, which lists its own copy of what is being sent, under a
   *  provisional ID and with the time at which it was handed over. */
  const refresh = async (local: LocalMessage, extra: Partial<Parameters<typeof h.rooms.bulkSyncRooms>[0][0]> = {}) => {
    passTime(40);
    await h.rooms.bulkSyncRooms([{
      id: ROOM, name: "Test Room", syncedAt: Date.now(), updatedAt: Date.now(), lastMessageTimestamp: Date.now(),
      lastMessageEventId: `~${ROOM}:${local.clientId}`, ...extra,
    }]);
  };
  /** The server's copy of an own message comes with /sync. */
  const echo = (local: LocalMessage, eventId = "$" + local.clientId, serverTs = serverNow()) => h.messages.rememberOwnEcho({
    eventId, clientId: local.clientId, roomId: ROOM, senderId: ME, senderMatrixId: "@me:server", serverTs,
  });
  const create = (content: string, extra: Partial<Parameters<typeof h.messages.createLocal>[0]> = {}) =>
    h.messages.createLocal({ roomId: ROOM, senderId: ME, content, ...extra });
  const send = async (content: string, maxRetries?: number) => {
    const calls = matrix.sendEncryptedText.mock.calls.length;
    const local = await sendTextViaQueue(h, content, { maxRetries });
    await vi.waitFor(() => expect(matrix.sendEncryptedText.mock.calls.length).toBeGreaterThan(calls));
    return local;
  };
  const outboxEmpty = () => vi.waitFor(async () => {
    await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
    void h.engine.processQueue();
    expect(await h.db.pendingOps.count()).toBe(0);
  }, { timeout: 3000, interval: 10 });

  describe("between sending and the answer", () => {
    it("the list is refreshed", async () => {
      const answer = deferred<string>();
      matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
      const local = await send("hello");
      await expectShown("hello (sending)");
      await refresh(local);
      await expectShown("hello (sending)");
      answer.resolve("$sent");
      await outboxEmpty();
      await expectShown("hello (sent)");
      expect((await room()).lastMessageEventId).toBe("$sent");
    });

    it("the list is refreshed, and the answer is a refusal", async () => {
      const answer = deferred<string>();
      matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
      const local = await send("hello", 1);
      await refresh(local);
      answer.reject(Object.assign(new Error("Not allowed"), { errcode: "M_FORBIDDEN", httpStatus: 403 }));
      await vi.waitFor(async () => expect((await h.messages.getByClientId(local.clientId))?.status).toBe("failed"));
      await expectShown("hello (failed)");

      const second = deferred<string>();
      matrix.sendEncryptedText.mockReset().mockReturnValueOnce(second.promise);
      await h.engine.retryTextMessage(ROOM, local.clientId);
      await expectShown("hello (sending)");
      await refresh(local);
      second.resolve("$sent");
      await outboxEmpty();
      await expectShown("hello (sent)");
    });

    it("the message comes back with /sync first", async () => {
      const answer = deferred<string>();
      matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
      const local = await send("hello");
      await refresh(local);
      expect(await echo(local, "$sent")).toBe(true);
      await expectShown("hello (sent)");
      answer.resolve("$sent");
      await outboxEmpty();
      await expectShown("hello (sent)");
    });

    it("the message comes back with a page of history first", async () => {
      const answer = deferred<string>();
      matrix.sendEncryptedText.mockReturnValueOnce(answer.promise);
      const local = await send("hello");
      await writer.writeMessages([parsed("$before", "earlier", NOON - MINUTE), copyOf(local, "$sent", serverNow())]);
      await expectShown("hello (sent)");
      answer.resolve("$sent");
      await outboxEmpty();
      await expectShown("hello (sent)");
    });

    it("the answer gets lost, only the echo says that it arrived", async () => {
      matrix.sendEncryptedText.mockRejectedValue(networkFault("timeout"));
      const local = await send("hello");
      await vi.waitFor(async () =>
        expect(await h.db.pendingOps.where("clientId").equals(local.clientId).first()).toMatchObject({ status: "pending", retries: 1 }));
      await refresh(local);
      await expectShown("hello (sending)");
      await echo(local, "$sent");
      await expectShown("hello (sent)");
      await outboxEmpty();
      await expectShown("hello (sent)");
    });

    it("the app is killed and started again", async () => {
      matrix.sendEncryptedText.mockReturnValueOnce(new Promise(() => undefined));
      const local = await send("hello");
      await refresh(local);
      h.engine.dispose(); // the op stays marked as running

      matrix.isReady.mockReturnValue(false);
      const next = new SyncEngine(h.db as never, h.messages, h.rooms, h.getRoomCrypto as never, vi.fn());
      try {
        await next.recoverStrandedOps(await next.snapshotStrandedOpIds());
        await expectShown("hello (sending)");
        await refresh(local, { lastMessageEventId: "$sent" }); // the first /sync has it already
        matrix.isReady.mockReturnValue(true);
        await vi.waitFor(async () => {
          await h.db.pendingOps.where("status").equals("pending").modify({ nextAttemptAt: 0 });
          void next.processQueue();
          expect(await h.db.pendingOps.count()).toBe(0);
        }, { timeout: 3000, interval: 10 });
        await expectShown("hello (sent)");
      } finally {
        next.dispose();
      }
    });

    it("it is written over, or taken back", async () => {
      matrix.isReady.mockReturnValue(false);
      const local = await sendTextViaQueue(h, "at five");
      await refresh(local);
      expect(await writer.editUnsentMessage(local.clientId, "at six")).toBe(true);
      await expectShown("at six (sending)");
      expect(await writer.deleteUnsentMessage(local.clientId, true)).toBe(true);
      await expectShown("earlier (sent)");
      expect((await room()).lastMessageTimestamp).toBe(NOON - MINUTE);
    });
  });

  // The phone dates a message when it is written, the server when it arrives.
  describe.each([["5 minutes ahead", 5 * MINUTE], ["right", 0], ["5 minutes behind", -5 * MINUTE]])("the clock is %s", (_name, skew) => {
    beforeEach(() => start(skew));

    it.each(["the server's copy", "a refresh of the list after a restart"])(
      "what I send is the last message at once, and stands where the server has it when that is known: by %s", async (source) => {
        const local = await create("hello");
        await expectShown("hello (sending)");
        expect((await room()).lastMessageTimestamp).toBeGreaterThan(NOON - MINUTE);
        passTime(200);
        const arrived = serverNow();
        await h.messages.confirmSent(local.clientId, "$sent", ROOM);
        expect((await h.messages.getByClientId(local.clientId))?.serverTs).toBeUndefined(); // the answer does not say
        if (source === "the server's copy") await echo(local, "$sent", arrived);
        else await refresh(local, { lastMessageEventId: "$sent", lastMessageTimestamp: arrived, updatedAt: arrived });
        await expectShown("hello (sent)");
        expect((await room()).lastMessageTimestamp).toBe(arrived);

        passTime(MINUTE / 2);
        await receive("$answer", "hi");
        expect(await room()).toMatchObject({
          lastMessagePreview: "hi", lastMessageEventId: "$answer", lastMessageTimestamp: serverNow(), lastMessageLocalStatus: "synced",
        });
      });

    it.each([
      "the outbox is faster", "/sync is faster", "/sync brings all at once", "a page of history brings all", "a page of history brings mine",
    ])(
      "what others write while mine waits for the network comes after it: %s", async (what) => {
        const local = await create("mine");
        passTime(10_000);
        const first = serverNow();
        passTime(10_000);
        const second = serverNow();
        passTime(MINUTE);
        const arrived = serverNow();
        const receiveTheirs = async () => {
          await receive("$1", "theirs 1", first);
          await receive("$2", "theirs 2", second);
        };
        const sendMine = async () => {
          await h.messages.confirmSent(local.clientId, "$mine", ROOM);
          await echo(local, "$mine", arrived);
        };
        const page = [
          parsed("$1", "theirs 1", first), parsed("$2", "theirs 2", second), copyOf(local, "$mine", arrived),
        ];
        if (what === "the outbox is faster") {
          await sendMine();
          await receiveTheirs();
        } else if (what === "/sync is faster") {
          await receiveTheirs();
          await sendMine();
        } else if (what === "/sync brings all at once") {
          await receiveAtOnce(page);
        } else if (what === "a page of history brings all") {
          await writer.writeMessages(page);
        } else {
          await receiveTheirs();
          await writer.writeMessages(page.slice(-1));
        }
        // By a clock that is ahead, mine was written after theirs: so the server's order decides.
        const last = skew > 0 ? "mine (sent)" : "theirs 2 (sent)";
        await expectShown(last);

        const date = (await room()).lastMessageTimestamp!;
        expect(date).toBeGreaterThanOrEqual(second);
        if (what === "the outbox is faster") expect(date).toBe(arrived); // the room does not go down again
        await writer.writeMessages(page);
        await expectShown(last);
        expect((await room()).lastMessageTimestamp).toBe(date);
      });

    it.each(["comes before the server's copy of what I sent", "/sync brings with that copy", "a page of history brings with it", "a push announces"])(
      "an answer that %s is not lost", async (what) => {
        const local = await create("hello");
        const copy = copyOf(local, "$sent", serverNow() + 100);
        passTime(MINUTE / 2);
        const answer = parsed("$answer", "hi", serverNow());
        if (what === "/sync brings with that copy") {
          await receiveAtOnce([copy, answer]);
        } else if (what === "a page of history brings with it") {
          await writer.writeMessages([copy, answer]);
        } else {
          await h.messages.confirmSent(local.clientId, "$sent", ROOM);
          if (what === "a push announces") {
            await echo(local, "$sent", copy.timestamp);
            await h.rooms.optimisticUpdateFromPush(ROOM, "New message", Date.now(), "peer", undefined, "$answer");
          }
          await receive("$answer", "hi");
          await writer.writeReaction({ eventId: "$r", targetEventId: "$sent", emoji: "👍", senderAddress: "peer", isMine: false });
          await echo(local, "$sent", copy.timestamp);
        }
        expect(await room()).toMatchObject({
          lastMessagePreview: "hi", lastMessageEventId: "$answer", lastMessageTimestamp: serverNow(), lastMessageReaction: null,
        });
        expect(await h.messages.getByClientId(local.clientId)).toMatchObject({ eventId: "$sent", status: "synced" });
      });

    it("two messages keep their order when the first one is confirmed or loaded late", async () => {
      const first = await create("one");
      passTime(1000);
      const second = await create("two");
      passTime(1000);
      await h.messages.confirmSent(first.clientId, "$one", ROOM);
      await echo(first, "$one");
      await writer.writeMessages([copyOf(first, "$one", serverNow())]);
      await expectShownInList("two (sending)");
      await h.messages.confirmSent(second.clientId, "$two", ROOM);
      await expectShownInList("two (sent)");
    });

    it("the first of two messages does not come back while the server's time of it is unknown", async () => {
      const first = await create("one");
      await h.messages.confirmSent(first.clientId, "$one", ROOM);
      passTime(1000);
      await echo(await create("two"), "$two");
      await expectShownInList("two (sent)");
    });

    it("when I take my last message back, the one written last before it is shown", async () => {
      const first = await create("one");
      await h.messages.confirmSent(first.clientId, "$one", ROOM);
      await echo(first, "$one");
      passTime(1000);
      await receive("$answer", "hi");
      passTime(1000);
      const second = await create("two");
      await expectShownInList("two (sending)");
      expect(await writer.deleteUnsentMessage(second.clientId, true)).toBe(true);
      await expectShownInList("hi (sent)");
    });

    it("a message read by the other side has two check marks in both places", async () => {
      const local = await create("hello");
      await refresh(local);
      await h.messages.confirmSent(local.clientId, "$sent", ROOM);
      await echo(local, "$sent");
      await expectShownInList("hello (sent)");
      // A receipt names an event; the store looks up the date of its row.
      await writer.writeReceipt({ eventId: "$sent", readerAddress: "peer", roomId: ROOM, timestamp: local.timestamp });
      await expectShownInList("hello (read)");
      const row = (await h.messages.getByEventId("$sent"))!;
      expect(localToMessage(row, (await room()).lastReadOutboundTs, ME).status).toBe("read");
    });

    const expectShownInList = async (text: string) => expect((await shown()).list).toBe(text);
  });

  describe("someone else's message", () => {
    it("wins when it is newer, and what I sent before it changes nothing any more", async () => {
      const local = await create("hello");
      passTime(1000);
      await receive("$answer", "hi");
      await expectShown("hi (sent)");
      await h.messages.updateStatus({ clientId: local.clientId }, "failed");
      await expectShown("hi (sent)");
      await h.messages.confirmSent(local.clientId, "$sent", ROOM);
      await echo(local, "$sent");
      await expectShown("hi (sent)");
    });

    it.each(["is edited", "is deleted", "gets a reaction", "is loaded again"])(
      "that %s while mine is on its way does not take the place of mine", async (what) => {
        const local = await create("hello");
        passTime(1000);
        if (what === "is edited") {
          await writer.writeEdit(ROOM, { targetEventId: "$before", senderMatrixId: "@peer:server", newContent: "corrected" }, "@peer:server");
        } else if (what === "is deleted") {
          await writer.writeRedaction({ redactedEventId: "$before", roomId: ROOM });
        } else if (what === "gets a reaction") {
          await writer.writeReaction({ eventId: "$r", targetEventId: "$before", emoji: "👍", senderAddress: "peer", isMine: false });
        } else {
          await writer.writeMessages([parsed("$before", "earlier", NOON - MINUTE)]);
        }
        await expectShown("hello (sending)");
        expect((await room()).lastMessageReaction).toBeNull();
        await h.messages.confirmSent(local.clientId, "$sent", ROOM);
        await expectShown("hello (sent)");
      });
  });

  it("a message sent from my other device is not marked as failed or sending", async () => {
    const local = await create("hello");
    await h.messages.markFailed(local.clientId);
    passTime(1000);
    await receive("$other", "from my tablet", serverNow(), { senderId: ME });
    await expectShown("from my tablet (sent)");
  });

  it("a push message does not inherit the clock, and is replaced by the message itself", async () => {
    const local = await create("hello");
    passTime(1000);
    await h.rooms.optimisticUpdateFromPush(ROOM, "New message", Date.now(), "peer", undefined, "$answer");
    expect(buildLastMessage(await room())).toMatchObject({ content: "New message", status: "sent" });
    await h.messages.updateStatus({ clientId: local.clientId }, "failed");
    expect(buildLastMessage(await room())).toMatchObject({ content: "New message", status: "sent" });
    await receive("$other", "the one before", Date.now() - 600);
    expect(buildLastMessage(await room())).toMatchObject({ content: "New message", status: "sent" });
    await receive("$answer", "hi", Date.now() - 300);
    await expectShown("hi (sent)");
  });

  it("a push that does not name its message is not taken for the one before it", async () => {
    await h.rooms.optimisticUpdateFromPush(ROOM, "New message", Date.now(), "peer");
    await writer.writeEdit(ROOM, { targetEventId: "$before", senderMatrixId: "@peer:server", newContent: "corrected" }, "@peer:server");
    expect((await room()).lastMessagePreview).toBe("New message");
  });

  it("a push that comes after I have answered does not hide my answer", async () => {
    const asked = serverNow();
    passTime(1000);
    await create("yes");
    passTime(1000);
    await h.rooms.optimisticUpdateFromPush(ROOM, "New message", Date.now(), "peer", undefined, "$question");
    await receive("$question", "coming?", asked);
    await expectShown("yes (sending)");
  });

  it.each(["/sync", "a page of history"])("a push for the first of two messages that come with %s", async (what) => {
    const messages = [parsed("$1", "one", serverNow()), parsed("$2", "two", serverNow() + 500)];
    passTime(2000);
    await h.rooms.optimisticUpdateFromPush(ROOM, "New message", Date.now(), "peer", undefined, "$1");
    if (what === "/sync") await receiveAtOnce(messages);
    else await writer.writeMessages(messages);
    await expectShown("two (sent)");
    expect((await room()).lastMessageTimestamp).toBe(messages[1].timestamp);
  });

  it("a message that comes while a page of history is being stored stays the last one", async () => {
    for (let round = 0; round < 40; round++) {
      passTime(MINUTE);
      const page = writer.writeMessages([parsed(`$old${round}`, "old", serverNow() - 1000)]);
      for (let i = 0; i < round; i++) await new Promise((resolve) => setImmediate(resolve));
      await Promise.all([page, receive(`$new${round}`, `new ${round}`)]);
      await expectShown(`new ${round} (sent)`);
    }
  });

  it("a page of history does not make a chat of a room that is not in the list", async () => {
    await h.db.rooms.clear();
    await writer.writeMessages([parsed("$1", "one", serverNow())]);
    expect(await h.db.rooms.count()).toBe(0);
  });

  it("a chat that is cleared while a message of mine is on its way stays empty", async () => {
    const local = await create("hello");
    passTime(1000);
    await h.rooms.clearHistory(ROOM, Date.now());
    passTime(1000);
    await h.messages.confirmSent(local.clientId, "$sent", ROOM);
    await writer.writeMessage(copyOf(local, "$sent", serverNow()), ME, null);
    expect(buildLastMessage(await room())).toBeUndefined();
    expect((await room()).lastMessageRowTs).toBeNull();
  });

  it("the first message of a chat that is not stored yet fails in the list too", async () => {
    await h.db.rooms.delete(ROOM);
    await h.db.messages.clear();
    const local = await create("hello");
    expect(await room()).toMatchObject({ id: ROOM, membership: "join", members: [], unreadCount: 0, isDeleted: false });
    await refresh(local, { isGroup: true, lastMessagePreview: "hello", lastMessageSenderId: ME, lastMessageLocalStatus: "synced" });
    await expectShown("hello (sending)");
    await h.messages.markFailed(local.clientId);
    await expectShown("hello (failed)");
    expect(await room()).toMatchObject({ name: "Test Room", isGroup: true });
  });

  describe("files", () => {
    const fileInfo = { name: "report.pdf", type: "application/pdf", size: 10, url: "blob:local" };
    const sentInfo = { ...fileInfo, url: "mxc://server/report" };

    it.each([
      [MessageType.image, "[photo]"], [MessageType.video, "[video]"], [MessageType.audio, "[voice message]"],
      [MessageType.videoCircle, "[video message]"], [MessageType.file, "report.pdf"],
    ])("a message of type %s stays in step with its upload", async (type, preview) => {
      const state = async () => {
        const [bubble] = (await h.messages.getMessages(ROOM)).slice(-1);
        const stored = await room();
        const entry = buildLastMessage(stored)!;
        expect(entry).toMatchObject({ type, content: preview });
        expect(entry.status).toBe(localToMessage(bubble, stored.lastReadOutboundTs, ME).status);
        return entry.status;
      };
      const local = await create("", { type, fileInfo, localBlobUrl: "blob:local", uploadProgress: 0 });
      await refresh(local);
      expect(await state()).toBe("sending");
      await h.messages.updateStatus({ clientId: local.clientId }, "failed");
      expect(await state()).toBe("failed");
      await h.messages.updateStatus({ clientId: local.clientId }, "pending");
      expect(await state()).toBe("sending");
      await h.messages.confirmMediaSent(local.clientId, "$sent", sentInfo, ROOM);
      expect(await state()).toBe("sent");
    });

    it("a cancelled upload is cancelled in the list, and gone with its bubble", async () => {
      const local = await create("", { type: MessageType.image, fileInfo, localBlobUrl: "blob:local", uploadProgress: 0 });
      await refresh(local);
      await h.messages.updateStatus({ clientId: local.clientId }, "cancelled");
      expect(buildLastMessage(await room())?.status).toBe("cancelled");
      expect(await h.messages.getByClientId(local.clientId)).not.toHaveProperty("uploadProgress");
      await writer.deleteUnsentMessage(local.clientId, true);
      await expectShown("earlier (sent)");
    });

    it("a cancelled upload that a kill left behind is gone from the list after the next start", async () => {
      const local = await create("", { type: MessageType.image, fileInfo, localBlobUrl: "blob:local", uploadProgress: 0 });
      await h.messages.updateStatus({ clientId: local.clientId }, "cancelled");
      passTime(10 * MINUTE);
      expect(await h.messages.cleanupCancelledUploads()).toBe(1);
      await expectShown("earlier (sent)");
    });

    it("an upload the queue still has is not shown as failed after a restart", async () => {
      const local = await create("", { type: MessageType.image, fileInfo, localBlobUrl: "blob:local", uploadProgress: 0 });
      await h.db.pendingOps.add({
        type: "send_file", roomId: ROOM, clientId: local.clientId, payload: {}, status: "pending", retries: 1, maxRetries: 5, createdAt: Date.now(),
      });
      await h.messages.markFailed(local.clientId); // as an older build did on every start
      await h.messages.recoverStuckMedia();
      expect(buildLastMessage(await room())?.status).toBe("sending");
    });
  });

  describe("after it was sent", () => {
    const sentText = async (content: string) => {
      const local = await create(content);
      await refresh(local);
      await echo(local, "$sent");
      return local;
    };

    it("an edit is seen in the list, also before the server has it", async () => {
      await sentText("at five");
      await h.db.transaction("rw", [h.db.messages, h.db.rooms, h.db.pendingOps], () => h.messages.editLocal("$sent", "at six"));
      await expectShown("at six (sent)");
      await writer.writeEdit(ROOM, { targetEventId: "$sent", senderMatrixId: "@me:server", newContent: "at seven" }, "@me:server");
      await expectShown("at seven (sent)");
    });

    it("a deletion is seen in the list and stays, also when history is loaded again", async () => {
      await sentText("at five");
      await writer.writeRedaction({ redactedEventId: "$sent", roomId: ROOM });
      expect((await room()).lastMessagePreview).toBe("🚫 Message deleted");
      await writer.writeMessages([parsed("$sent", "at five", serverNow(), { senderId: ME })]);
      expect((await room()).lastMessagePreview).toBe("🚫 Message deleted");
    });

    it("a reaction to the message before mine is not shown with mine", async () => {
      await writer.writeReaction({ eventId: "$r", targetEventId: "$before", emoji: "👍", senderAddress: "peer", isMine: false });
      expect((await room()).lastMessageReaction).toMatchObject({ emoji: "👍" });
      await create("hello");
      expect((await room()).lastMessageReaction).toBeNull();
    });

    it("a reaction is seen in the list", async () => {
      await sentText("at five");
      await writer.writeReaction({ eventId: "$r", targetEventId: "$sent", emoji: "👍", senderAddress: "peer", isMine: false });
      expect((await room()).lastMessageReaction).toMatchObject({ emoji: "👍" });
      await writer.writeMessages([parsed("$sent", "at five", serverNow(), { senderId: ME })]);
      expect((await room()).lastMessageReaction).toMatchObject({ emoji: "👍" });
      await expectShown("at five (sent)");
    });
  });
});
