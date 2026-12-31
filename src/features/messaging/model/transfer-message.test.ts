// @vitest-environment happy-dom
/** The chat message about a PKOIN payment, on the real chat database. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({ isReady: () => false }), // the outbox keeps what it gets
}));

import { MessageType } from "@/entities/chat/model/types";
import { closeChatDb, getChatDb, initChatDb } from "@/shared/lib/local-db";
import { queueTransferMessage } from "./transfer-message";

const TXID = "a".repeat(64);
let accounts = 0;
let account = "";
const openChats = (user = account) => initChatDb(user, async () => undefined);
const queue = (more: { note?: string; account?: string } = {}) =>
  queueTransferMessage({ clientId: "payment-1", account, roomId: "!anna", txId: TXID, ...more });

beforeEach(() => {
  account = `PTransfer${++accounts}`;
  openChats();
});
afterEach(() => closeChatDb());

describe("queueTransferMessage", () => {
  it("is an ordinary text with a Bastyon link, which the outbox encrypts and sends", async () => {
    expect(await queue()).toBe(true);

    const content = `bastyon://i?stx=${TXID}`;
    const { db } = getChatDb();
    const [row] = await db.messages.toArray();
    expect(row).toMatchObject({
      clientId: "payment-1", roomId: "!anna", senderId: account, type: MessageType.text, status: "pending", content,
    });
    // Amount and parties come from the chain, not from the sender.
    expect(row.transferInfo).toBeUndefined();
    expect(await db.pendingOps.toArray()).toMatchObject([
      { type: "send_message", clientId: "payment-1", roomId: "!anna", payload: { content, noPreview: true } },
    ]);
  });

  it("has the sender's note before the link", async () => {
    await queue({ note: "  Payment for lunch " });
    const [row] = await getChatDb().db.messages.toArray();
    expect(row.content).toBe(`Payment for lunch\nbastyon://i?stx=${TXID}`);
  });

  it("exists once, however often it is asked for", async () => {
    expect(await Promise.all([queue(), queue()])).toEqual([true, true]);
    closeChatDb();
    openChats();
    expect(await queue()).toBe(true);

    const { db } = getChatDb();
    expect([await db.messages.count(), await db.pendingOps.count()]).toEqual([1, 1]);
  });

  it("does not get into the chats of another account", async () => {
    expect(await queue({ account: "PSomebody" })).toBe(false);
    expect(await getChatDb().db.messages.count()).toBe(0);
    closeChatDb();
    expect(await queue()).toBe(false);
  });
});
