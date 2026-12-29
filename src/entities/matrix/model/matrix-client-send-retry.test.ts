// @vitest-environment happy-dom
/**
 * Regression: SyncEngine retries a send with the same txnId (the message's
 * clientId). The SDK keeps the first attempt's local echo under that txnId and
 * throws "known txnId" on a second sendEvent, so after one failed or timed-out
 * attempt every retry failed and the message never left. A retry must reuse
 * the attempt the SDK already holds.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { Room } from "matrix-js-sdk-bastyon/lib/models/room";
import { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";
import { EventStatus } from "matrix-js-sdk-bastyon/lib/models/event-status";
import { MatrixScheduler } from "matrix-js-sdk-bastyon/lib/scheduler";
import { MemoryStore } from "matrix-js-sdk-bastyon/lib/store/memory";
import { MatrixClientService } from "./matrix-client";
import { ownEventTransaction } from "@/shared/lib/matrix/event-sender";

vi.mock("matrix-js-sdk-bastyon/lib/browser-index.js", () => ({
  createClient: vi.fn(),
  ContentHelpers: { makeTextMessage: vi.fn((body: string) => ({ msgtype: "m.text", body })) },
  MatrixError: class MatrixError extends Error {},
  EventStatus: {
    NOT_SENT: "not_sent", SENDING: "sending", QUEUED: "queued", ENCRYPTING: "encrypting",
    SENT: "sent", CANCELLED: "cancelled",
  },
}));

const ROOM_ID = "!room:example";

function priorEvent(status: string | null, id: string, originTs?: number) {
  return {
    status,
    getId: () => id,
    // The stale-echo guard reads the raw origin_server_ts the SDK stamps on
    // local echoes in sendEvent (Date.now() at creation). Omitted → the
    // guard conservatively treats the attempt as live.
    ...(originTs !== undefined ? { event: { origin_server_ts: originTs } } : {}),
  };
}

function serviceWith(prior?: ReturnType<typeof priorEvent>) {
  const room = { getEventForTxnId: vi.fn(() => prior) };
  const client = {
    getRoom: vi.fn(() => room),
    sendEvent: vi.fn(async () => ({ event_id: "$fresh" })),
    resendEvent: vi.fn(async () => ({ event_id: "$resent" })),
  };
  const service = new MatrixClientService("matrix.example");
  (service as unknown as { client: unknown }).client = client;
  return { service, client, room };
}

describe("MatrixClientService send retry by txnId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("correlates a missing transaction only for the matching author, room and server event", async () => {
    const { service, client } = serviceWith();
    const txnId = crypto.randomUUID();
    const content = { msgtype: "m.audio", body: "Audio" };
    await service.sendEncryptedText(ROOM_ID, content, txnId);
    const marked = { ...content, "chat.forta.send_id": txnId };
    expect(client.sendEvent).toHaveBeenCalledWith(ROOM_ID, "m.room.message", marked, txnId);
    const sender = "@me:example";
    const echo = { event_id: "$event", room_id: ROOM_ID, sender, type: "m.room.message", content: marked };
    expect(ownEventTransaction(echo, "$event", ROOM_ID, sender)).toBe(txnId);
    expect(ownEventTransaction(echo, "$event", ROOM_ID, "@me:other")).toBeUndefined();
    expect(ownEventTransaction(echo, "$event", "!other:example", sender)).toBeUndefined();
    expect(ownEventTransaction(echo, "$other", ROOM_ID, sender)).toBeUndefined();
    expect(ownEventTransaction({ ...echo, unsigned: { transaction_id: "sdk" } }, "$event", ROOM_ID, sender)).toBe("sdk");
  });

  it("sends normally when the SDK holds no attempt for the txnId", async () => {
    const { service, client } = serviceWith(undefined);

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).resolves.toBe("$fresh");
    expect(client.sendEvent).toHaveBeenCalledWith(ROOM_ID, "m.room.message", { body: "x" }, "cli_1");
  });

  it("resends the earlier attempt when it failed", async () => {
    const prior = priorEvent("not_sent", "~!room:example:cli_1");
    const { service, client, room } = serviceWith(prior);

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).resolves.toBe("$resent");
    expect(client.resendEvent).toHaveBeenCalledWith(prior, room);
    expect(client.sendEvent).not.toHaveBeenCalled();
  });

  it("returns the event id when the earlier attempt was already sent", async () => {
    const { service, client } = serviceWith(priorEvent("sent", "$already"));

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).resolves.toBe("$already");
    expect(client.sendEvent).not.toHaveBeenCalled();
    expect(client.resendEvent).not.toHaveBeenCalled();
  });

  it("fails fast while the earlier attempt is still in flight", async () => {
    const { service, client } = serviceWith(priorEvent("sending", "~!room:example:cli_1"));

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).rejects.toMatchObject({
      name: "SendInFlightError",
      message: expect.stringContaining("earlier attempt is sending"),
    });
    expect(client.sendEvent).not.toHaveBeenCalled();
  });

  it.each([EventStatus.SENDING, EventStatus.QUEUED])(
    "recovers an orphaned %s echo through real SDK transitions and the same txnId",
    async status => {
      const fetchFn = vi.fn(async (_url: RequestInfo | URL) => Response.json({ event_id: "$resent" }));
      const client = new MatrixClient({
        baseUrl: "https://local.invalid", userId: "@user:local", store: new MemoryStore(),
        scheduler: new MatrixScheduler(), fetchFn,
      });
      const room = new Room(ROOM_ID, client, "@user:local");
      client.store.storeRoom(room);
      const event = new MatrixEvent({
        type: "m.room.message", content: { msgtype: "m.text", body: "x" },
        event_id: "~!room:example:cli_1", origin_server_ts: Date.now() - 61_000,
        sender: "@user:local", room_id: ROOM_ID,
      });
      event.setTxnId("cli_1");
      event.setStatus(EventStatus.SENDING);
      room.addPendingEvent(event, "cli_1");
      if (status === EventStatus.QUEUED) room.updatePendingEvent(event, status);
      const service = new MatrixClientService("matrix.example");
      (service as unknown as { client: unknown }).client = client;

      await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).resolves.toBe("$resent");
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(String(fetchFn.mock.calls[0][0])).toContain("/send/m.room.message/cli_1");
      expect(event.status).toBe(EventStatus.SENT);
    },
  );

  it.each(["sending", "queued", "encrypting"])("does not requeue a live %s echo based on age", async status => {
    const prior = priorEvent(status, "~!room:example:cli_1", Date.now() - 61_000);
    const { service, client } = serviceWith(prior);
    Object.assign(client, { scheduler: {
      queueAlgorithm: () => "message",
      getQueueForEvent: () => status === "encrypting" ? null : [prior],
    } });

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).rejects.toMatchObject({
      name: "SendInFlightError",
    });
    expect(client.resendEvent).not.toHaveBeenCalled();
  });

  it("keeps soft-polling an in-flight echo that is still fresh", async () => {
    const prior = priorEvent("queued", "~!room:example:cli_1", Date.now() - 5_000);
    const { service, client } = serviceWith(prior);

    await expect(service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1")).rejects.toMatchObject({
      name: "SendInFlightError",
    });
    expect(client.resendEvent).not.toHaveBeenCalled();
  });

  it("fails as a plain error for a cancelled attempt, so retries still end", async () => {
    const { service } = serviceWith(priorEvent("cancelled", "~!room:example:cli_1"));

    const err = await service.sendEncryptedText(ROOM_ID, { body: "x" }, "cli_1").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("Error");
  });

  it("applies the same to plain text sends with a txnId", async () => {
    const prior = priorEvent("not_sent", "~!room:example:cli_2");
    const { service, client } = serviceWith(prior);

    await expect(service.sendText(ROOM_ID, "hello", "cli_2")).resolves.toBe("$resent");
    expect(client.resendEvent).toHaveBeenCalledTimes(1);
  });
});
