import { describe, it, expect, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { MessageRepository } from "../message-repository";
import { ChatDatabase, type LocalMessage } from "../schema";
import { MessageType } from "@/entities/chat/model/types";
import { SERVER_FILE_TOO_LARGE_ERROR } from "../upload-error";

describe("MessageRepository.updateStatus — persists sendError for 413", () => {
  let db: ChatDatabase;
  let repo: MessageRepository;

  beforeEach(async () => {
    db = new ChatDatabase(`test-send-error-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await db.open();
    repo = new MessageRepository(db);
  });

  afterEach(async () => {
    await db.delete();
  });

  it("stores sendError and clears uploadProgress on failed", async () => {
    const clientId = "cli_413";
    await db.messages.add({
      eventId: null,
      clientId,
      roomId: "!room:server",
      senderId: "me",
      content: "",
      timestamp: Date.now(),
      type: MessageType.video,
      status: "pending",
      version: 1,
      softDeleted: false,
      uploadProgress: 29,
      fileInfo: { name: "clip.mp4", type: "video/mp4", size: 52_000_000 },
    } as LocalMessage);

    await repo.updateStatus({ clientId }, "failed", SERVER_FILE_TOO_LARGE_ERROR);

    const msg = await db.messages.where("clientId").equals(clientId).first();
    expect(msg?.status).toBe("failed");
    expect(msg?.sendError).toBe(SERVER_FILE_TOO_LARGE_ERROR);
    expect(msg?.uploadProgress).toBeUndefined();
  });
});
