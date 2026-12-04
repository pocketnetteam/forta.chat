import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType, MsgType } from "matrix-js-sdk-bastyon/lib/@types/event";
import { SDPStreamMetadataKey } from "matrix-js-sdk-bastyon/lib/webrtc/callEventTypes";
import { MatrixClient } from "matrix-js-sdk-bastyon/lib/client";
import { Room } from "matrix-js-sdk-bastyon/lib/models/room";
import type { MatrixEvent } from "matrix-js-sdk-bastyon/lib/models/event";
import { MemoryStore } from "matrix-js-sdk-bastyon/lib/store/memory";
import { createSendTimeoutFetch, SEND_EVENT_NETWORK_TIMEOUT_MS } from "./send-transport";

const roomId = "!room:local";
const txnId = "test/txn %";
const testServer = "https://local.invalid";

function setup(encrypted: boolean) {
  const started = Promise.withResolvers<string>();
  const fetchFn = createSendTimeoutFetch((resource, init) => {
    started.resolve(String(resource));
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ event_id: "$event" })), 16_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  }, SEND_EVENT_NETWORK_TIMEOUT_MS, (id: string, txn: string) =>
    client.getRoom(id)?.getEventForTxnId(txn)?.getType());
  const client: MatrixClient = new MatrixClient({
    baseUrl: testServer, userId: "@user:local", deviceId: "test", store: new MemoryStore(), fetchFn,
  });
  const room = new Room(roomId, client, "@user:local");
  client.store.storeRoom(room);
  if (encrypted) {
    // Replace only cryptography. The SDK still registers the pending event,
    // keeps its original type and builds the encrypted PUT including its txn id.
    const cryptoStep = client as unknown as { encryptEventIfNeeded(event: MatrixEvent): Promise<void> };
    vi.spyOn(cryptoStep, "encryptEventIfNeeded").mockImplementation(async event => {
      event.makeEncrypted("m.room.encrypted", { ciphertext: "test" }, "", "");
    });
  }
  return { client, started: started.promise };
}

afterEach(() => vi.useRealTimers());

describe.each([false, true])("room signalling (encrypted=%s)", encrypted => {
  it("allows a delayed renegotiation response while the call is established", async () => {
    vi.useFakeTimers();
    const { client, started } = setup(encrypted);
    const sent = client.sendEvent(roomId, EventType.CallNegotiate, {
      call_id: "call", version: "1", party_id: "test", lifetime: 60_000,
      description: { type: "offer", sdp: "test", toJSON: () => ({ type: "offer", sdp: "test" }) },
      [SDPStreamMetadataKey]: {},
    }, txnId);
    const outcome = sent.then(() => "sent", () => "failed");
    expect(await started).toContain(encrypted ? "/send/m.room.encrypted/" : "/send/m.call.negotiate/");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await outcome).toBe("sent");
  });

  it("still aborts a delayed chat message in the same kind of room", async () => {
    vi.useFakeTimers();
    const { client, started } = setup(encrypted);
    const sent = client.sendEvent(roomId, EventType.RoomMessage, { msgtype: MsgType.Text, body: "test" }, txnId);
    const outcome = sent.then(() => "sent", () => "failed");
    expect(await started).toContain(encrypted ? "/send/m.room.encrypted/" : "/send/m.room.message/");
    await vi.advanceTimersByTimeAsync(SEND_EVENT_NETWORK_TIMEOUT_MS);
    expect(await outcome).toBe("failed");
  });
});
