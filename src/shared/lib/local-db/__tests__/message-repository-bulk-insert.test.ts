import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatDatabase, type LocalMessage } from "../schema";
import { MessageRepository } from "../message-repository";
import { MessageType } from "@/entities/chat/model/types";

const message = (n: number): LocalMessage => ({
  eventId: `$m${n}`, clientId: `srv_$m${n}`, roomId: "!a:s", senderId: "peer", content: "hello",
  timestamp: 1_000, type: MessageType.text, status: "synced", version: 1, softDeleted: false,
});

describe("MessageRepository.bulkInsert", () => {
  let db: ChatDatabase;
  let repo: MessageRepository;

  beforeEach(async () => {
    db = new ChatDatabase(`bulk-insert-${Date.now()}-${Math.random()}`);
    await db.open();
    repo = new MessageRepository(db);
  });
  afterEach(() => db.delete());

  it("stores a message once when the sync brings it at the same moment", async () => {
    // The sync comes a little later each time, so that it meets every step.
    for (let n = 0; n < 12; n++) {
      const fromHistory = repo.bulkInsert([message(n)]);
      for (let turn = 0; turn < n; turn++) await new Promise((resolve) => setImmediate(resolve));
      const fromSync = db.transaction("rw", db.messages, () => repo.upsertFromServer(message(n)));
      await Promise.all([fromHistory, fromSync]);
    }
    const ids = (await db.messages.toArray()).map((row) => row.eventId);
    expect(ids).toEqual([...new Set(ids)]);
    expect(ids).toHaveLength(12);
  });
});
