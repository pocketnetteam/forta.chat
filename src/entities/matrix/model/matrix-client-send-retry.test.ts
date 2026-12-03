// @vitest-environment happy-dom
/**
 * Regression: SyncEngine retries a send with the same txnId (the message's
 * clientId). The SDK keeps the first attempt's local echo under that txnId and
 * throws "known txnId" on a second sendEvent, so after one failed or timed-out
 * attempt every retry failed and the message never left. A retry must reuse
 * the attempt the SDK already holds.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MatrixClientService } from "./matrix-client";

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

function priorEvent(status: string | null, id: string) {
  return { status, getId: () => id };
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
