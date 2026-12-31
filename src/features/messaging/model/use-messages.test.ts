// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { useChatStore, MessageStatus, MessageType } from "@/entities/chat";
import { useAuthStore } from "@/entities/auth";
import { enqueue, getQueue } from "@/shared/lib/offline-queue";
import { makeMsg } from "@/test-utils";

// Mock auth store
vi.mock("@/entities/auth", () => ({
  useAuthStore: vi.fn(() => ({
    address: "PMyAddress123456789012345678901234",
    pcrypto: null,
  })),
}));

// Spy on the toast composable so error flows can be asserted.
const mockToast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
    close: vi.fn(),
    message: { value: "" },
    type: { value: "info" },
    show: { value: false },
  }),
}));

// Mock connectivity
vi.mock("@/shared/lib/connectivity", () => ({
  useConnectivity: vi.fn(() => ({ isOnline: { value: true } })),
}));

// Mock heic2any — happy path returns a JPEG blob; per-test overrides via
// vi.mocked(heic2anyDefault).mockRejectedValueOnce(...) when needed.
vi.mock("heic2any", () => ({
  default: vi.fn(async () => new Blob(["jpegBytes"], { type: "image/jpeg" })),
}));

// Mock MatrixClientService with all needed methods
const mockRedactEvent = vi.fn();
const mockSendReaction = vi.fn(() => "$reaction_event_1");
const mockSendEncryptedText = vi.fn<
  (roomId: string, content: Record<string, unknown>, clientId?: string) => string
>(() => "$server_event_1");
const mockSendText = vi.fn(() => "$server_event_1");
const mockSendPollStart = vi.fn(() => "$poll_event_1");
const mockSendPollResponse = vi.fn();
const mockSendPollEnd = vi.fn();
const mockIsReady = vi.fn(() => true);
const mockSetTyping = vi.fn();

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: vi.fn(() => ({
    isReady: () => mockIsReady(),
    getUserId: () => "@mockuser:server",
    sendText: mockSendText,
    sendEncryptedText: mockSendEncryptedText,
    redactEvent: mockRedactEvent,
    sendReaction: mockSendReaction,
    setTyping: mockSetTyping,
    uploadContent: vi.fn(() => "mxc://server/uploaded"),
    sendPollStart: mockSendPollStart,
    sendPollResponse: mockSendPollResponse,
    sendPollEnd: mockSendPollEnd,
    getRoom: vi.fn(),
  })),
  resetMatrixClientService: vi.fn(),
  MatrixClientService: vi.fn(),
}));

import { useMessages } from "./use-messages";

describe("useMessages", () => {
  let chatStore: ReturnType<typeof useChatStore>;
  let messaging: ReturnType<typeof useMessages>;

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createTestingPinia({ stubActions: false }));
    chatStore = useChatStore();
    chatStore.activeRoomId = "!room:server";
    messaging = useMessages();
  });

  // ─── toggleReaction ───────────────────────────────────────────

  describe("toggleReaction", () => {
    it("adds a new reaction (first reaction on message)", async () => {
      const msg = makeMsg({ roomId: "!room:server" });
      chatStore.addMessage("!room:server", msg);

      await messaging.toggleReaction(msg.id, "👍");

      // Should have called optimisticAddReaction then sendReaction
      const reactions = chatStore.messages["!room:server"][0].reactions;
      expect(reactions?.["👍"]).toBeDefined();
      expect(mockSendReaction).toHaveBeenCalledWith("!room:server", msg.id, "👍");
    });

    it("toggles off same emoji (redacts)", async () => {
      const msg = makeMsg({ roomId: "!room:server" });
      chatStore.addMessage("!room:server", msg);

      // Simulate existing reaction with server event ID
      chatStore.optimisticAddReaction("!room:server", msg.id, "👍", "PMyAddress123456789012345678901234");
      chatStore.setReactionEventId("!room:server", msg.id, "👍", "$existing_reaction");

      await messaging.toggleReaction(msg.id, "👍");

      expect(mockRedactEvent).toHaveBeenCalledWith("!room:server", "$existing_reaction");
    });

    it("replaces different emoji (redacts old + sends new)", async () => {
      const msg = makeMsg({ roomId: "!room:server" });
      chatStore.addMessage("!room:server", msg);

      // Simulate existing "❤️" reaction with server event ID
      chatStore.optimisticAddReaction("!room:server", msg.id, "❤️", "PMyAddress123456789012345678901234");
      chatStore.setReactionEventId("!room:server", msg.id, "❤️", "$old_reaction");

      await messaging.toggleReaction(msg.id, "😂");

      // Should redact old and send new
      expect(mockRedactEvent).toHaveBeenCalledWith("!room:server", "$old_reaction");
      expect(mockSendReaction).toHaveBeenCalledWith("!room:server", msg.id, "😂");
    });

    it("shows toast when sendReaction throws", async () => {
      mockToast.mockClear();
      const msg = makeMsg({ roomId: "!room:server" });
      chatStore.addMessage("!room:server", msg);
      mockSendReaction.mockImplementationOnce(() => {
        throw new Error("network error");
      });

      await messaging.toggleReaction(msg.id, "👍");

      expect(mockToast).toHaveBeenCalled();
      expect(mockToast.mock.calls[0][1]).toBe("error");
    });
  });

  // ─── sendTransferMessage ──────────────────────────────────────

  describe("sendTransferMessage", () => {
    const TXID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    it("sends a plain Bastyon stx link, not a JSON body with unverifiable amount/parties", async () => {
      await messaging.sendTransferMessage(TXID);

      expect(mockSendText).toHaveBeenCalled();
      const body = (mockSendText.mock.calls[0] as any[])[1] as string;
      expect(body).toBe(`bastyon://i?stx=${TXID}`);
      expect(body).not.toContain("_transfer");

      // Shown like any message with a transaction link (TransactionLinkCard).
      const msgs = chatStore.messages["!room:server"];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].type).toBe(MessageType.text);
      expect(msgs[0].transferInfo).toBeUndefined();
    });

    it("puts the sender's note before the link", async () => {
      await messaging.sendTransferMessage(TXID, "  Payment for lunch ");

      const body = (mockSendText.mock.calls[0] as any[])[1] as string;
      expect(body).toBe(`Payment for lunch\nbastyon://i?stx=${TXID}`);
    });
  });

  // ─── sendPoll ─────────────────────────────────────────────────

  describe("sendPoll", () => {
    it("builds MSC3381 poll format", async () => {
      await messaging.sendPoll("Favorite color?", ["Red", "Blue", "Green"]);

      expect(mockSendPollStart).toHaveBeenCalled();
      const content = (mockSendPollStart.mock.calls[0] as any[])[1] as Record<string, any>;
      const poll = content["org.matrix.msc3381.poll.start"];
      expect(poll.question.body).toBe("Favorite color?");
      expect(poll.answers).toHaveLength(3);
      expect(poll.answers[0].body).toBe("Red");
      expect(poll.answers[1].id).toBe("opt-1");
      expect(poll.kind).toBe("org.matrix.msc3381.poll.disclosed");
      expect(poll.max_selections).toBe(1);
    });

    it("adds optimistic poll message to store", async () => {
      await messaging.sendPoll("Yes or No?", ["Yes", "No"]);

      const msgs = chatStore.messages["!room:server"];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].type).toBe(MessageType.poll);
      expect(msgs[0].pollInfo?.question).toBe("Yes or No?");
      expect(msgs[0].pollInfo?.options).toHaveLength(2);
    });
  });

  // ─── votePoll ─────────────────────────────────────────────────

  describe("votePoll", () => {
    it("sends m.poll.response with m.reference relates_to and MSC3381 answers", async () => {
      await messaging.votePoll("$poll1", "opt-1");

      expect(mockSendPollResponse).toHaveBeenCalledWith("!room:server", {
        "m.relates_to": {
          rel_type: "m.reference",
          event_id: "$poll1",
        },
        "org.matrix.msc3381.poll.response": {
          answers: ["opt-1"],
        },
      });
    });

    it("allows changing vote (MSC3381 last-vote-wins)", async () => {
      await messaging.votePoll("$poll1", "opt-0");
      await messaging.votePoll("$poll1", "opt-2");

      expect(mockSendPollResponse).toHaveBeenCalledTimes(2);
      expect(mockSendPollResponse).toHaveBeenLastCalledWith(
        "!room:server",
        expect.objectContaining({
          "m.relates_to": expect.objectContaining({ event_id: "$poll1" }),
          "org.matrix.msc3381.poll.response": { answers: ["opt-2"] },
        }),
      );
    });

    it("noops when no active room", async () => {
      chatStore.activeRoomId = null as unknown as string;
      await messaging.votePoll("$poll1", "opt-0");
      expect(mockSendPollResponse).not.toHaveBeenCalled();
    });

    it("shows toast when sendPollResponse throws", async () => {
      mockToast.mockClear();
      mockSendPollResponse.mockRejectedValueOnce(new Error("server error"));
      await messaging.votePoll("$poll1", "opt-0");

      expect(mockToast).toHaveBeenCalled();
      const toastArgs = mockToast.mock.calls[0];
      expect(toastArgs[1]).toBe("error");
    });
  });

  // ─── sendMessage (optimistic UI guarantee) ────────────────────

  describe("sendMessage", () => {
    it("returns false when roomId is empty", async () => {
      chatStore.activeRoomId = null as unknown as string;
      const result = await messaging.sendMessage("hello");
      expect(result).toBe(false);
    });

    it("returns false when content is empty", async () => {
      const result = await messaging.sendMessage("   ");
      expect(result).toBe(false);
    });

    it("creates optimistic message and sends via legacy path", async () => {
      const result = await messaging.sendMessage("Hello world");
      expect(result).toBe(true);
      const msgs = chatStore.messages["!room:server"];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].content).toBe("Hello world");
      expect(msgs[0].status).toBe(MessageStatus.sent);
      expect(mockSendText).toHaveBeenCalled();
    });

    it("shows optimistic message as failed when matrixService is not ready (legacy path)", async () => {
      mockIsReady.mockReturnValue(false);
      const result = await messaging.sendMessage("I should still appear");
      expect(result).toBe(true);
      const msgs = chatStore.messages["!room:server"];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].content).toBe("I should still appear");
      expect(msgs[0].status).toBe(MessageStatus.failed);
      expect(mockSendText).not.toHaveBeenCalled();
    });

    it("marks message as failed when sendText throws", async () => {
      mockSendText.mockRejectedValueOnce(new Error("Network error"));
      const result = await messaging.sendMessage("Will fail on send");
      expect(result).toBe(true);
      const msgs = chatStore.messages["!room:server"];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].status).toBe(MessageStatus.failed);
    });
  });

  // ─── sendReply (optimistic UI guarantee) ──────────────────────

  describe("sendReply", () => {
    it("returns false when no replyTo is set", async () => {
      chatStore.replyingTo = null;
      const result = await messaging.sendReply("reply text");
      expect(result).toBe(false);
    });

    it("creates optimistic reply and sends via legacy path", async () => {
      const replyTarget = makeMsg({ roomId: "!room:server", content: "original" });
      chatStore.addMessage("!room:server", replyTarget);
      chatStore.replyingTo = replyTarget;

      const result = await messaging.sendReply("my reply");
      expect(result).toBe(true);
      const msgs = chatStore.messages["!room:server"];
      // original + reply
      expect(msgs).toHaveLength(2);
      const reply = msgs[1];
      expect(reply.content).toBe("my reply");
      expect(reply.replyTo).toBeDefined();
      expect(chatStore.replyingTo).toBeNull();
    });

    it("shows optimistic reply as failed when matrixService not ready (legacy path)", async () => {
      mockIsReady.mockReturnValue(false);
      const replyTarget = makeMsg({ roomId: "!room:server" });
      chatStore.addMessage("!room:server", replyTarget);
      chatStore.replyingTo = replyTarget;

      const result = await messaging.sendReply("reply when offline");
      expect(result).toBe(true);
      const msgs = chatStore.messages["!room:server"];
      const reply = msgs[1];
      expect(reply.content).toBe("reply when offline");
      expect(reply.status).toBe(MessageStatus.failed);
    });
  });

  describe("while the local database is not open", () => {
    it("never sends a reply readable for everyone into a private chat whose keys are missing", async () => {
      const crypto = { ensureMembers: async () => undefined, canBeEncrypt: () => false, requiresEncryption: () => true };
      vi.mocked(useAuthStore).mockReturnValueOnce({ address: "me", pcrypto: { rooms: { "!room:server": crypto } } } as never);
      chatStore.replyingTo = { id: "$original", senderId: "user1", content: "original" };
      await useMessages().sendReply("secret");
      expect(mockSendEncryptedText).not.toHaveBeenCalled();
      expect(chatStore.messages["!room:server"][0].status).toBe(MessageStatus.failed);
    });

    it("keeps a text typed offline until the client is ready", async () => {
      enqueue({ id: "typed", roomId: "!room:server", content: "hello", timestamp: 1 });
      mockIsReady.mockReturnValue(false);
      await messaging.drainOfflineQueue();
      expect(getQueue()).toHaveLength(1);
      mockIsReady.mockReturnValue(true);
      await messaging.drainOfflineQueue();
      expect(mockSendText).toHaveBeenCalledWith("!room:server", "hello");
      expect(getQueue()).toHaveLength(0);
    });
  });

  // ─── deleteMessages (bulk) ────────────────────────────────────

  describe("deleteMessages (bulk)", () => {
    beforeEach(() => {
      // Reset mock return values that vi.clearAllMocks() doesn't clear
      mockIsReady.mockReturnValue(true);
      mockRedactEvent.mockReset();
    });

    it("redacts ALL selected messages when forEveryone=true", async () => {
      const m1 = makeMsg({ roomId: "!room:server", id: "$e1" });
      const m2 = makeMsg({ roomId: "!room:server", id: "$e2" });
      const m3 = makeMsg({ roomId: "!room:server", id: "$e3" });
      chatStore.addMessage("!room:server", m1);
      chatStore.addMessage("!room:server", m2);
      chatStore.addMessage("!room:server", m3);

      const result = await messaging.deleteMessages(["$e1", "$e2", "$e3"], true);

      expect(mockRedactEvent).toHaveBeenCalledTimes(3);
      expect(mockRedactEvent).toHaveBeenCalledWith("!room:server", "$e1", "deleted");
      expect(mockRedactEvent).toHaveBeenCalledWith("!room:server", "$e2", "deleted");
      expect(mockRedactEvent).toHaveBeenCalledWith("!room:server", "$e3", "deleted");
      expect(result.succeeded).toBe(3);
      expect(result.failed).toBe(0);
    });

    it("continues on partial failure and reports counts", async () => {
      mockRedactEvent.mockImplementation(
        async (_roomId: string, eventId: string): Promise<void> => {
          if (eventId === "$e2") throw new Error("transient network");
        },
      );
      const m1 = makeMsg({ roomId: "!room:server", id: "$e1" });
      const m2 = makeMsg({ roomId: "!room:server", id: "$e2" });
      const m3 = makeMsg({ roomId: "!room:server", id: "$e3" });
      chatStore.addMessage("!room:server", m1);
      chatStore.addMessage("!room:server", m2);
      chatStore.addMessage("!room:server", m3);

      const result = await messaging.deleteMessages(["$e1", "$e2", "$e3"], true);

      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(1);
    });

    it("skips redact and only marks locally deleted when forEveryone=false", async () => {
      const m1 = makeMsg({ roomId: "!room:server", id: "$e1" });
      const m2 = makeMsg({ roomId: "!room:server", id: "$e2" });
      chatStore.addMessage("!room:server", m1);
      chatStore.addMessage("!room:server", m2);

      const result = await messaging.deleteMessages(["$e1", "$e2"], false);

      expect(mockRedactEvent).not.toHaveBeenCalled();
      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(0);
      // removeMessage marks as deleted (WhatsApp-style placeholder), doesn't splice
      const roomMsgs = chatStore.messages["!room:server"];
      expect(roomMsgs.every((m) => m.deleted === true)).toBe(true);
    });

    it("handles empty array gracefully", async () => {
      const result = await messaging.deleteMessages([], true);
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(0);
      expect(mockRedactEvent).not.toHaveBeenCalled();
    });

    it("returns zero on all-fail when matrixService is not ready", async () => {
      mockIsReady.mockReturnValue(false);
      const m1 = makeMsg({ roomId: "!room:server", id: "$e1" });
      chatStore.addMessage("!room:server", m1);

      const result = await messaging.deleteMessages(["$e1"], true);
      // No redact attempted (service not ready) — treat as no-op
      expect(mockRedactEvent).not.toHaveBeenCalled();
      expect(result.failed + result.succeeded).toBe(1);
    });
  });

  // ─── forwardMessages (bulk) ───────────────────────────────────

  describe("forwardMessages (bulk)", () => {
    beforeEach(() => {
      mockIsReady.mockReturnValue(true);
      mockSendEncryptedText.mockReset();
      mockSendEncryptedText.mockImplementation(() => "$fwd_sent_event");
    });

    it("forwards N selected messages to the target room", async () => {
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "hi", senderId: "user1" });
      const m2 = makeMsg({ roomId: "!src:server", id: "$m2", content: "there", senderId: "user1" });
      chatStore.addMessage("!src:server", m1);
      chatStore.addMessage("!src:server", m2);

      const result = await messaging.forwardMessages(
        ["$m1", "$m2"],
        "!target:server",
      );

      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(0);
      // All sends went to TARGET room, not the source.
      const roomIds = (mockSendEncryptedText.mock.calls as unknown[][]).map((c) => c[0]);
      expect(roomIds.every((r) => r === "!target:server")).toBe(true);
      expect(roomIds.length).toBe(2);
    });

    it("preserves source-order by timestamp when ids arrive scrambled", async () => {
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "first", timestamp: 10 });
      const m2 = makeMsg({ roomId: "!src:server", id: "$m2", content: "second", timestamp: 20 });
      const m3 = makeMsg({ roomId: "!src:server", id: "$m3", content: "third", timestamp: 30 });
      chatStore.addMessage("!src:server", m1);
      chatStore.addMessage("!src:server", m2);
      chatStore.addMessage("!src:server", m3);

      await messaging.forwardMessages(["$m3", "$m1", "$m2"], "!target:server");

      const bodies = (mockSendEncryptedText.mock.calls as unknown[][]).map(
        (c) => (c[1] as { body?: string })?.body,
      );
      expect(bodies).toEqual(["first", "second", "third"]);
    });

    it("continues on partial failure and reports counts", async () => {
      mockSendEncryptedText.mockImplementation(
        (_roomId: string, content: { body?: string }) => {
          if (content?.body === "bad") throw new Error("transient");
          return "$ok";
        },
      );
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "good1", timestamp: 1 });
      const m2 = makeMsg({ roomId: "!src:server", id: "$m2", content: "bad", timestamp: 2 });
      const m3 = makeMsg({ roomId: "!src:server", id: "$m3", content: "good2", timestamp: 3 });
      chatStore.addMessage("!src:server", m1);
      chatStore.addMessage("!src:server", m2);
      chatStore.addMessage("!src:server", m3);

      const result = await messaging.forwardMessages(
        ["$m1", "$m2", "$m3"],
        "!target:server",
      );
      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(1);
    });

    it("attaches forwarded_from attribution when sender is known", async () => {
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "orig", senderId: "userA" });
      chatStore.addMessage("!src:server", m1);

      await messaging.forwardMessages(["$m1"], "!target:server");

      const call = (mockSendEncryptedText.mock.calls as unknown[][])[0];
      const content = call[1] as Record<string, unknown>;
      expect(content.forwarded_from).toEqual(
        expect.objectContaining({ sender_id: "userA" }),
      );
    });

    it("handles empty array gracefully", async () => {
      const result = await messaging.forwardMessages([], "!target:server");
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(0);
      expect(mockSendEncryptedText).not.toHaveBeenCalled();
    });

    it("omits forwarded_from when withSenderInfo option is false", async () => {
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "anon", senderId: "userA" });
      chatStore.addMessage("!src:server", m1);

      await messaging.forwardMessages(["$m1"], "!target:server", { withSenderInfo: false });

      const call = (mockSendEncryptedText.mock.calls as unknown[][])[0];
      const content = call[1] as Record<string, unknown>;
      expect(content.forwarded_from).toBeUndefined();
    });

    it("uses opts.sources when activeMessages/messages no longer hold the selection", async () => {
      // Regression: ForwardPicker switches to the target room before Send.
      // Under Dexie local-first the source timeline is gone from memory, so
      // looking up by id alone forwarded nothing.
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "from-source", senderId: "user1", timestamp: 10 });
      const m2 = makeMsg({ roomId: "!src:server", id: "$m2", content: "also-source", senderId: "user1", timestamp: 20 });
      chatStore.activeRoomId = "!target:server";
      // Target room only — mimics post-switch Dexie state with empty source cache.
      chatStore.addMessage("!target:server", makeMsg({
        roomId: "!target:server",
        id: "$unrelated",
        content: "already here",
      }));

      const result = await messaging.forwardMessages(
        ["$m1", "$m2"],
        "!target:server",
        { sources: [m1, m2] },
      );

      expect(result.succeeded).toBe(2);
      expect(result.failed).toBe(0);
      const bodies = (mockSendEncryptedText.mock.calls as unknown[][]).map(
        (c) => (c[1] as { body?: string })?.body,
      );
      expect(bodies).toEqual(["from-source", "also-source"]);
    });

    it("falls back to chatStore.forwardingMessages when sources opt is omitted", async () => {
      const m1 = makeMsg({ roomId: "!src:server", id: "$m1", content: "drafted", senderId: "user1" });
      chatStore.activeRoomId = "!target:server";
      chatStore.forwardingMessages = [m1];

      const result = await messaging.forwardMessages(["$m1"], "!target:server");

      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(0);
      const body = (mockSendEncryptedText.mock.calls as unknown[][])[0][1] as { body?: string };
      expect(body.body).toBe("drafted");
    });

    it("reports all failed when no source messages can be resolved", async () => {
      chatStore.activeRoomId = "!target:server";
      const result = await messaging.forwardMessages(["$missing"], "!target:server");
      expect(result).toEqual({ succeeded: 0, failed: 1 });
      expect(mockSendEncryptedText).not.toHaveBeenCalled();
    });
  });

  // ─── setTyping ──────────────────────────────────────────────────

  describe("setTyping", () => {
    it("uses chatStore.activeRoomId when no override is given", () => {
      chatStore.activeRoomId = "!room:server";
      messaging.setTyping(true);
      expect(mockSetTyping).toHaveBeenCalledWith("!room:server", true);
    });

    it("uses the explicit roomId override even when activeRoomId differs", () => {
      // The user has switched to a new chat; we still need to stop typing
      // in the OLD one whose id activeRoomId no longer holds.
      chatStore.activeRoomId = "!new:server";
      messaging.setTyping(false, "!old:server");
      expect(mockSetTyping).toHaveBeenCalledWith("!old:server", false);
    });

    it("noops when neither override nor activeRoomId are set", () => {
      chatStore.activeRoomId = null;
      messaging.setTyping(true);
      expect(mockSetTyping).not.toHaveBeenCalled();
    });
  });
});

// ─── convertHeicToJpeg ────────────────────────────────────────────

describe("convertHeicToJpeg", () => {
  it("returns input file unchanged for non-HEIC MIME", async () => {
    const { convertHeicToJpeg } = await import("./use-messages");
    const file = new File(["abc"], "photo.jpg", { type: "image/jpeg" });
    const out = await convertHeicToJpeg(file);
    expect(out).toBe(file);
  });

  it("renames .heic file extension to .jpg", async () => {
    const { convertHeicToJpeg } = await import("./use-messages");
    const file = new File(["heicData"], "IMG_1234.heic", { type: "image/heic" });
    const out = await convertHeicToJpeg(file);
    expect(out.name).toBe("IMG_1234.jpg");
    expect(out.type).toBe("image/jpeg");
  });

  it("renames .heif extension to .jpg, MIME image/jpeg", async () => {
    const { convertHeicToJpeg } = await import("./use-messages");
    const file = new File(["heifData"], "photo.HEIF", { type: "image/heif" });
    const out = await convertHeicToJpeg(file);
    expect(out.name).toBe("photo.jpg");
    expect(out.type).toBe("image/jpeg");
  });

  it("falls back to original file if heic2any throws", async () => {
    const heic2anyMod = await import("heic2any");
    vi.mocked(heic2anyMod.default).mockRejectedValueOnce(new Error("unsupported"));
    const { convertHeicToJpeg } = await import("./use-messages");
    const file = new File(["heicData"], "broken.heic", { type: "image/heic" });
    const out = await convertHeicToJpeg(file);
    expect(out).toBe(file); // fail-open
  });
});
