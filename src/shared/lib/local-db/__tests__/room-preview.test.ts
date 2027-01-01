import { describe, expect, it } from "vitest";
import { MessageType } from "@/entities/chat/model/types";
import { roomPreviewOf, showsMessage } from "../room-preview";
import type { LocalMessage, LocalRoom } from "../schema";

const row = (extra: Partial<LocalMessage> = {}): LocalMessage => ({
  eventId: "$mine", clientId: "c1", roomId: "!r:s", senderId: "me", content: "hello", timestamp: 1000,
  type: MessageType.text, status: "synced", version: 1, softDeleted: false, ...extra,
});
const call = { callInfo: { callType: "voice" as const, missed: true }, systemMeta: { template: "system.missedVoiceCall", senderAddr: "me" } };

describe("showsMessage", () => {
  it.each<[string, Partial<LocalRoom> | undefined, Partial<LocalMessage>, boolean]>([
    ["the same event", { lastMessageEventId: "$mine" }, {}, true],
    ["the same message of mine, before the server has named it", { lastMessageClientId: "c1", lastMessageRowTs: 1000 }, { eventId: null }, true],
    ["another message of mine", { lastMessageClientId: "c2", lastMessageRowTs: 1000, lastMessageTimestamp: 1000 }, {}, false],
    ["somebody else's message of the same moment", { lastMessageEventId: "$theirs", lastMessageRowTs: 1000, lastMessageTimestamp: 1000 }, {}, false],
    ["an entry of an older build with the date of a message of mine", { lastMessageTimestamp: 1000 }, { eventId: null }, true],
    ["an entry of an older build, and a message I did not send", { lastMessageTimestamp: 1000 }, { clientId: "srv_$mine" }, false],
    ["a room that is not stored", undefined, {}, false],
  ])("%s", (_name, room, message, expected) => {
    expect(showsMessage(room as LocalRoom | undefined, row(message))).toBe(expected);
  });
});

describe("roomPreviewOf", () => {
  const deleted = { lastMessagePreview: "🚫 Message deleted", lastMessageCallInfo: undefined, lastMessageSystemMeta: undefined, lastMessageDecryptionStatus: undefined };
  it.each<[string, Partial<LocalMessage>, Partial<LocalRoom>]>([
    ["a text", {}, { lastMessagePreview: "hello", lastMessageEventId: "$mine", lastMessageClientId: "c1", lastMessageRowTs: 1000, lastMessageLocalStatus: "synced" }],
    ["a long text", { content: "a".repeat(300) }, { lastMessagePreview: "a".repeat(200) }],
    ["a text that is empty", { content: "" }, { lastMessagePreview: "[message]" }],
    ["somebody else's", { clientId: "srv_$mine" }, { lastMessageClientId: undefined }],
    ["a call", { type: MessageType.system, ...call }, { lastMessageCallInfo: call.callInfo, lastMessageSystemMeta: call.systemMeta }],
    ["one that cannot be read yet", { content: "[encrypted]", decryptionStatus: "pending" }, { lastMessageDecryptionStatus: "pending" }],
    ["one I have deleted", { softDeleted: true, decryptionStatus: "failed", ...call }, deleted],
    ["one the server has deleted", { deleted: true, decryptionStatus: "failed", ...call }, deleted],
  ])("%s", (_name, message, expected) => {
    expect(roomPreviewOf(row(message))).toMatchObject(expected);
  });
});
