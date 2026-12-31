import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createForwardDrafts, type ForwardRun } from "../forward-drafts";
import { MessageStatus, MessageType, type Message } from "../types";

const ANNA = "!anna:server";
const BOSS = "!boss:server";

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  roomId: "!source:server",
  senderId: "peter",
  content: `private words ${id}`,
  timestamp: 5,
  status: MessageStatus.sent,
  type: MessageType.text,
  ...overrides,
});

describe("createForwardDrafts", () => {
  let forwards: ReturnType<typeof createForwardDrafts>;
  let log: ReturnType<typeof vi.spyOn>;

  const forwardTo = (roomId: string, ...messages: Message[]) => {
    if (messages.length === 1) forwards.initForward(messages[0]);
    else forwards.initBulkForward(messages);
    forwards.saveForwardDraft(roomId);
  };
  const send = (roomId: string): ForwardRun => {
    const run = forwards.startForward(roomId);
    if (!run) throw new Error("nothing to send");
    return run;
  };
  const waitsIn = (roomId: string) => {
    const draft = forwards.getForwardDraft(roomId);
    return draft && (draft.single ? [draft.single.id] : draft.batch.map((m) => m.id));
  };

  beforeEach(() => {
    log = vi.spyOn(console, "info").mockImplementation(() => {});
    forwards = createForwardDrafts((address) => `name of ${address}`);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("asks for a chat, then waits in the picked one only", () => {
    forwards.initForward(message("$1"));
    expect(forwards.forwardPickerRequested.value).toBe(true);
    expect(forwards.forwardingMessage.value?.id).toBe("$1");

    forwards.saveForwardDraft(ANNA);

    expect(waitsIn(ANNA)).toEqual(["$1"]);
    expect(waitsIn(BOSS)).toBeNull();
    expect(forwards.forwardingMessage.value).toBeNull();
  });

  it("names the original author of a forwarded forward and keeps its real sender for decryption", () => {
    forwards.initForward(message("$1", { forwardedFrom: { senderId: "olga", senderName: "Olga" } }));
    expect(forwards.forwardingMessage.value).toMatchObject({
      senderId: "olga", senderName: "Olga", sourceSenderId: "peter",
    });
  });

  it("forgets a forward for which no chat was picked", () => {
    forwards.initBulkForward([message("$1"), message("$2")]);
    forwards.cancelForward();
    forwards.saveForwardDraft(ANNA);
    expect(waitsIn(ANNA)).toBeNull();
  });

  describe("forward to another chat", () => {
    beforeEach(() => {
      forwardTo(ANNA, message("$1"), message("$2"));
      forwards.toggleForwardSender(ANNA);
      forwards.moveForwardDraft(ANNA);
      expect(forwards.forwardingMessages.value).toHaveLength(2);
    });

    it("moves it, together with the chosen settings", () => {
      forwards.saveForwardDraft(BOSS);
      expect(waitsIn(ANNA)).toBeNull();
      expect(waitsIn(BOSS)).toEqual(["$1", "$2"]);
      expect(forwards.getForwardDraft(BOSS)?.withSenderInfo).toBe(false);
    });

    it("leaves it where it is when the picker is closed", () => {
      forwards.cancelForward();
      expect(waitsIn(ANNA)).toEqual(["$1", "$2"]);
    });

    it("leaves nothing behind when it is handed to another app instead", () => {
      forwards.cancelForward({ isShared: true });
      expect(waitsIn(ANNA)).toBeNull();
    });
  });

  describe("sending", () => {
    it("takes a forward once and shows it until everything is in the outbox", () => {
      forwardTo(ANNA, message("$1"));
      const run = send(ANNA);

      expect(forwards.startForward(ANNA)).toBeNull();
      expect(forwards.isForwardRunning(ANNA)).toBe(true);
      expect(waitsIn(ANNA)).toEqual(["$1"]);

      forwards.finishForward(run, null);
      expect(forwards.isForwardRunning(ANNA)).toBe(false);
      expect(waitsIn(ANNA)).toBeNull();
    });

    it("runs in several chats at a time", () => {
      forwardTo(ANNA, message("$1"));
      forwardTo(BOSS, message("$1"));
      const [toAnna, toBoss] = [send(ANNA), send(BOSS)];

      forwards.finishForward(toBoss, toBoss.draft);

      expect(forwards.isForwardRunning(ANNA)).toBe(true);
      expect(forwards.isForwardRunning(BOSS)).toBe(false);
      expect(waitsIn(BOSS)).toEqual(["$1"]);
      expect(toAnna.signal.aborted).toBe(false);
    });

    it("offers what could not be sent again, in its own chat", () => {
      forwardTo(ANNA, message("$1"), message("$2"));
      const run = send(ANNA);
      forwards.finishForward(run, { ...run.draft, batch: run.draft.batch.slice(1) });
      expect(waitsIn(ANNA)).toEqual(["$2"]);
      expect(forwards.startForward(ANNA)).not.toBeNull();
    });

    it("prefers a forward the user has prepared for the chat meanwhile", () => {
      forwardTo(ANNA, message("$1"));
      const run = send(ANNA);
      forwardTo(ANNA, message("$2"));
      expect(waitsIn(ANNA)).toEqual(["$1"]);

      forwards.finishForward(run, run.draft);
      expect(waitsIn(ANNA)).toEqual(["$2"]);
    });

    it("stops at once when it is cancelled, and nothing of it comes back", () => {
      forwardTo(ANNA, message("$1"));
      const run = send(ANNA);
      forwards.dropForwardDraft(ANNA);
      expect(run.signal.aborted).toBe(true);
      expect(waitsIn(ANNA)).toBeNull();

      forwardTo(ANNA, message("$2"));
      const next = send(ANNA);
      forwards.finishForward(run, run.draft); // the cancelled one ends late

      expect(forwards.isForwardRunning(ANNA)).toBe(true);
      expect(next.signal.aborted).toBe(false);
    });
  });

  it("shows nothing to the next account and lets nothing through", () => {
    forwardTo(ANNA, message("$1"));
    forwardTo(BOSS, message("$2"));
    forwards.initForward(message("$3"));
    const run = send(ANNA);
    expect(run.isSignedOut()).toBe(false);

    forwards.clearForwards();
    forwards.finishForward(run, run.draft);

    expect(run.signal.aborted).toBe(true);
    expect(run.isSignedOut()).toBe(true);
    expect([waitsIn(ANNA), waitsIn(BOSS)]).toEqual([null, null]);
    expect(forwards.forwardingMessage.value).toBeNull();
    expect(forwards.forwardPickerRequested.value).toBe(false);
  });

  it("logs what was taken, returned and cancelled, without the words", () => {
    forwardTo(ANNA, message("$1", { type: MessageType.video }));
    const run = send(ANNA);
    forwards.finishForward(run, run.draft);
    send(ANNA);
    forwards.dropForwardDraft(ANNA);

    const lines = log.mock.calls.map((call: unknown[]) => call.join(" ").replace(/took=\d+ms/, "took=…"));
    expect(lines).toEqual([
      `[forward] taken: room=${ANNA} type=video id=$1`,
      `[forward] returned: room=${ANNA} type=video id=$1 took=…`,
      `[forward] taken: room=${ANNA} type=video id=$1`,
      `[forward] cancelled: room=${ANNA} took=…`,
    ]);
  });
});
