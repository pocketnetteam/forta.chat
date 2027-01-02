// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import {
  createOutboundHarness, DEFAULT_ROOM_ID, DEFAULT_SENDER, disposeSyncEngineHarness, networkFault,
  seedRoom, waitUntilOpGone, type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { EventWriter } from "@/shared/lib/local-db/event-writer";
import { UserRepository } from "@/shared/lib/local-db/user-repository";
import { useMessages } from "../use-messages";

let h: OutboundHarness;
let writer: EventWriter;
const chat = vi.hoisted(() => ({ activeRoomId: "", replyingTo: null as unknown }));
const matrix = vi.hoisted(() => ({
  ready: true,
  isReady: () => matrix.ready,
  sendEncryptedText: vi.fn<(room: string, content: Record<string, unknown>, id: string) => Promise<string>>(),
  redactEvent: vi.fn<(room: string, id: string) => Promise<void>>(async () => undefined),
  uploadContent: vi.fn(async () => "mxc://server/voice"),
}));
vi.mock("@/entities/chat", async () => ({
  ...await vi.importActual<typeof import("@/entities/chat/model/types")>("@/entities/chat/model/types"),
  useChatStore: () => chat,
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: DEFAULT_SENDER }) }));
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline: { value: true } }) }));
vi.mock("../use-file-download", () => ({}));
vi.mock("../send-error-bus", () => ({ reportSendError: vi.fn() }));
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  getChatDb: () => ({ db: h.db, syncEngine: h.engine, messages: h.messages, rooms: h.rooms, eventWriter: writer }),
}));

/** The bubble carries its local ID until the server has confirmed it, and the
 *  user may act on that ID later. */
describe("changing a message that was tapped before it had a server ID", () => {
  let scope: ReturnType<typeof effectScope>;
  let messaging: ReturnType<typeof useMessages>;
  beforeEach(async () => {
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    Object.assign(chat, { activeRoomId: DEFAULT_ROOM_ID, replyingTo: null });
    matrix.ready = true;
    matrix.redactEvent.mockClear();
    matrix.sendEncryptedText.mockReset().mockImplementation(async (_room, _content, id) => "$" + id);
    h = createOutboundHarness({ cryptoPreset: "publicPlaintext" });
    await h.db.open();
    await seedRoom(h.db);
    writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    scope = effectScope();
    messaging = scope.run(useMessages)!;
  });
  afterEach(async () => {
    vi.useRealTimers();
    scope.stop();
    vi.restoreAllMocks();
    await disposeSyncEngineHarness(h);
  });

  const row = async () => (await h.db.messages.toArray())[0];
  /** The entry of the chat in the chat list. */
  const entry = () => h.db.rooms.get(DEFAULT_ROOM_ID);

  it("deletes it by its server ID when it was confirmed in the meantime", async () => {
    await messaging.sendMessage("secret");
    const { clientId } = await row();
    await waitUntilOpGone(h.db, clientId);
    await messaging.deleteMessage(clientId, true);
    expect(await row()).toMatchObject({ eventId: "$" + clientId, softDeleted: true });
    await vi.waitFor(() => expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$" + clientId));
    expect((await h.db.rooms.get(DEFAULT_ROOM_ID))?.lastMessagePreview).not.toBe("secret");
  });

  it("edits a waiting text in the outbox while the server is not reachable", async () => {
    matrix.ready = false;
    await messaging.sendMessage("at five");
    const { clientId } = await row();
    await messaging.editMessage(clientId, "at six");
    expect(await row()).toMatchObject({ content: "at six" });
    matrix.ready = true;
    await waitUntilOpGone(h.db, clientId);
    expect(matrix.sendEncryptedText.mock.calls.map(call => call[1].body)).toEqual(["at six"]);
  });

  it.each([["was confirmed while the user typed", false], ["is edited while the server is not reachable", true]])(
    "edits it by its server ID when it %s", async (_name, isOffline) => {
      await messaging.sendMessage("at five");
      const { clientId } = await row();
      await waitUntilOpGone(h.db, clientId);
      matrix.ready = !isOffline;
      await messaging.editMessage(isOffline ? "$" + clientId : clientId, "at six");
      expect(await row()).toMatchObject({ content: "at six", edited: true });
      expect(await entry()).toMatchObject({ lastMessagePreview: "at six", lastMessageLocalStatus: "synced" });
      matrix.ready = true;
      await vi.waitFor(() => expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(2), { timeout: 3000 });
      expect(matrix.sendEncryptedText.mock.calls[1][1]).toMatchObject({
        "m.new_content": { body: "at six" }, "m.relates_to": { rel_type: "m.replace", event_id: "$" + clientId },
      });
    });

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["one message", id => messaging.deleteMessage(id, true)],
    ["a selection", id => messaging.deleteMessages([id], true)],
  ])("deleting %s while the server is not reachable hides it now and deletes it there later", async (_name, remove) => {
    await messaging.sendMessage("secret");
    const { clientId } = await row();
    await waitUntilOpGone(h.db, clientId);
    matrix.ready = false;
    await remove("$" + clientId);
    expect(await row()).toMatchObject({ softDeleted: true });
    expect(matrix.redactEvent).not.toHaveBeenCalled();
    matrix.ready = true;
    await vi.waitFor(() => expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$" + clientId), { timeout: 3000 });
  });

  it("a cancelled upload whose event had arrived leaves the chat and is deleted there too", async () => {
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("timeout"));
    await messaging.sendAudio(new File(["voice"], "voice.webm", { type: "audio/webm" }), { duration: 3 });
    const { clientId } = await row();
    await vi.waitFor(async () => expect((await h.db.pendingOps.toArray())[0]).toMatchObject({ status: "pending", retries: 1 }));

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await messaging.cancelMediaUpload({ _key: clientId } as never);
    expect((await row()).status).toBe("cancelled");
    expect(await entry()).toMatchObject({ lastMessageLocalStatus: "cancelled" });
    await vi.advanceTimersByTimeAsync(3000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect(await h.messages.getMessages(DEFAULT_ROOM_ID)).toEqual([]));
    expect((await entry())?.lastMessagePreview).toBeUndefined();

    await h.messages.rememberOwnEcho({
      eventId: "$landed", clientId, roomId: DEFAULT_ROOM_ID, senderId: DEFAULT_SENDER, senderMatrixId: "@me:server",
    });
    await vi.waitFor(() => expect(matrix.redactEvent).toHaveBeenCalledWith(DEFAULT_ROOM_ID, "$landed"));
    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
  });
});
