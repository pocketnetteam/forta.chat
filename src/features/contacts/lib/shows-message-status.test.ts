// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { MessageStatus, MessageType, type ChatRoom, type Message } from "@/entities/chat";
import { makeMsg, makeRoom } from "@/test-utils";
import { showsMessageStatus } from "./shows-message-status";

const room = (last?: Partial<Message>): ChatRoom =>
  makeRoom({ lastMessage: last && makeMsg({ senderId: "me", content: "hi", status: MessageStatus.sending, ...last }) });

describe("showsMessageStatus", () => {
  it.each<[string, Partial<Message> | undefined, boolean]>([
    ["a message of mine", {}, true],
    ["a photo of mine", { type: MessageType.image, content: "[photo]" }, true],
    ["somebody else's message", { senderId: "peer" }, false],
    ["a system line", { type: MessageType.system }, false],
    ["a message without a text to show", { content: "" }, false],
    ["a deleted message, as the list stores it", { content: "🚫 Message deleted" }, false],
    ["a deleted message, as the chat has it", { deleted: true }, false],
    ["a chat without messages", undefined, false],
  ])("%s", (_name, last, expected) => {
    expect(showsMessageStatus(room(last), "me")).toBe(expected);
  });

  it("nobody is signed in", () => {
    expect(showsMessageStatus(room({}), null)).toBe(false);
  });
});
