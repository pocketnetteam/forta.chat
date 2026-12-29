import { afterEach, expect, it, vi } from "vitest";
import { EventType, MsgType } from "matrix-js-sdk-bastyon/lib/@types/event";
import { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { Room } from "matrix-js-sdk-bastyon/lib/models/room";
import { MemoryStore } from "matrix-js-sdk-bastyon/lib/store/memory";
import { MatrixScheduler } from "matrix-js-sdk-bastyon/lib/scheduler";
import { createSendTimeoutFetch, queueMessagesPerRoom, retryRateLimitOnly } from "./send-transport";

afterEach(() => vi.useRealTimers());

it("the actual SDK scheduler can send text after a voice PUT returns only headers", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const transport = vi.fn(async () => {
    if (transport.mock.calls.length === 1) {
      started.resolve();
      return new Response(new ReadableStream({ start() {} }));
    }
    return Response.json({ event_id: "$text" });
  });
  const client = new MatrixClient({
    baseUrl: "https://local.invalid", userId: "@user:local", store: new MemoryStore(),
    fetchFn: createSendTimeoutFetch(transport, 1000),
    scheduler: new MatrixScheduler(retryRateLimitOnly(MatrixScheduler.RETRY_BACKOFF_RATELIMIT), queueMessagesPerRoom),
  });
  const room = new Room("!room:local", client, "@user:local");
  client.store.storeRoom(room);
  const first = client.sendEvent(room.roomId, EventType.RoomMessage, {
    msgtype: MsgType.Audio, body: "Audio", url: "mxc://local/voice", info: { duration: 15000 },
  }, "voice").then(() => "sent", () => "failed");
  await started.promise;
  await vi.advanceTimersByTimeAsync(1100);
  expect(room.getEventForTxnId("voice")?.status).toBe("not_sent");
  expect(await first).toBe("failed");
  const next = client.sendEvent(room.roomId, EventType.RoomMessage, { msgtype: MsgType.Text, body: "next" }, "text");
  await vi.advanceTimersByTimeAsync(10);
  await expect(next).resolves.toMatchObject({ event_id: "$text" });
  expect(transport).toHaveBeenCalledTimes(2);
});
