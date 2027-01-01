// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createOutboundHarness, disposeSyncEngineHarness, kickOpDue, networkFault, waitTicks, waitUntilOpGone, waitUntilOpStatus,
  type OutboundHarness,
} from "@/shared/lib/local-db/__tests__/sync-engine-test-helpers";
import { EventWriter } from "@/shared/lib/local-db/event-writer";
import { UserRepository } from "@/shared/lib/local-db/user-repository";
import { MessageType } from "@/entities/chat/model/types";
import { hasAskedForPairing, PAIRING_LINE_CONTENT, pairingRequestRooms, pairingSystemMeta, rememberPairingRequest } from "@/shared/lib/bastywin-pair";
import { bindHiddenChats } from "@/shared/lib/hidden-chats";
import { hexEncode, tetatetid } from "@/shared/lib/matrix/functions";
import { seedAccounts, seedUnderSeparatePin } from "@/test-utils/locked-app";

const ME = "PMyAddress123456789012345678901234";
const COMPUTER = "PComputer1234567890123456789012345";
const OTHER = "POtherOne1234567890123456789012345";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const hex = (address: string) => hexEncode(address).toLowerCase();
const id = (address: string) => `@${hex(address)}:matrix.pocketnet.app`;

interface RawEvent { event_id: string; type: string; sender: string; origin_server_ts: number; state_key?: string }
interface FakeRoom { name: string; members: Map<string, string>; events: RawEvent[] }

/** The server's clock runs apart from the phone's. */
let serverTime = 1_000_000;
const rooms = new Map<string, FakeRoom>();
let eventCount = 0;
const happens = (roomId: string, type: string, sender: string, state_key?: string) => {
  const event: RawEvent = { event_id: `$${++eventCount}`, type, sender: id(sender), origin_server_ts: serverTime += 10, ...(state_key === undefined ? {} : { state_key }) };
  rooms.get(roomId)!.events.push(event);
  return event;
};
const moves = (roomId: string, address: string, membership: string) => {
  rooms.get(roomId)!.members.set(id(address), membership);
  happens(roomId, "m.room.member", address, id(address));
};

/** /sync brings only the last events of a room. */
const LIVE_EVENTS = 4;
const matrix = {
  isReady: () => true,
  hasAllRooms: () => true,
  isChatsReady: () => true,
  getUserId: () => id(ME),
  isMe: (userId: string) => userId === id(ME),
  matrixId: (localpart: string) => `@${localpart}:matrix.pocketnet.app`,
  getRooms: () => [...rooms].map(([roomId, room]) => sdkRoom(roomId, room)),
  getRoom: (roomId: string) => rooms.has(roomId) ? sdkRoom(roomId, rooms.get(roomId)!) : null,
  createRoom: vi.fn(async (opts: { room_alias_name: string; name: string; invite: string[] }) => {
    if ([...rooms.values()].some((room) => room.name === opts.name)) throw { errcode: "M_ROOM_IN_USE" };
    const roomId = `!${rooms.size + 1}:matrix.pocketnet.app`;
    rooms.set(roomId, { name: opts.name, members: new Map(), events: [] });
    happens(roomId, "m.room.create", ME, "");
    moves(roomId, ME, "join");
    for (const type of ["m.room.power_levels", "m.room.join_rules", "m.set.encrypted", "m.room.name"]) happens(roomId, type, ME, "");
    rooms.get(roomId)!.members.set(opts.invite[0], "invite");
    happens(roomId, "m.room.member", ME, opts.invite[0]);
    return { room_id: roomId };
  }),
  joinRoom: vi.fn(),
  deleteAlias: vi.fn(async () => false),
  setPowerLevel: vi.fn(),
  kick: vi.fn(async (roomId: string, userId: string) => { rooms.get(roomId)!.members.set(userId, "leave"); }),
  sendEncryptedText: vi.fn(async (roomId: string, _content: Record<string, unknown>, _id: string) => happens(roomId, "m.room.message", ME).event_id),
  redactEvent: vi.fn(async () => undefined),
  fetchRoomEvent: vi.fn(async (roomId: string, eventId: string) => rooms.get(roomId)!.events.find((e) => e.event_id === eventId) ?? null),
  fetchTokenBefore: vi.fn(async (_roomId: string, eventId: string): Promise<string | null> => eventId),
  fetchMessagesPage: vi.fn(async (roomId: string, token: string, limit: number) => {
    const { events } = rooms.get(roomId)!;
    const before = events.slice(0, events.findIndex((e) => e.event_id === token));
    return { chunk: before.slice(-limit).reverse(), end: null };
  }),
};
function sdkRoom(roomId: string, room: FakeRoom) {
  return {
    roomId, name: room.name, selfMembership: room.members.get(id(ME)), getJoinRule: () => "invite",
    getMembers: () => [...room.members].map(([userId, membership]) => ({ userId, membership })),
    getLastActiveTimestamp: () => room.events[room.events.length - 1]?.origin_server_ts ?? 0,
    getLiveTimeline: () => ({ getEvents: () => room.events.slice(-LIVE_EVENTS).map((event) => ({ event })) }),
  };
}
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const chatStore = {
  activeRoomId: null as string | null,
  rooms: [] as { id: string }[],
  addRoom: vi.fn((room: { id: string }) => { chatStore.rooms.push(room); }),
  acceptInvite: vi.fn(async (roomId: string) => { moves(roomId, ME, "join"); }),
  removeRoom: vi.fn(async (roomId: string) => { rooms.get(roomId)!.members.set(id(ME), "leave"); }),
};
vi.mock("@/entities/chat", async () => ({ ...await vi.importActual<object>("@/entities/chat/model/types"), useChatStore: () => chatStore }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: ME }) }));
vi.mock("@/entities/user", () => ({ useUserStore: () => ({ getUser: () => undefined }) }));

let h: OutboundHarness;
let writer: EventWriter;
vi.mock("@/shared/lib/local-db", () => ({
  getChatDb: () => ({ db: h.db, messages: h.messages, rooms: h.rooms, syncEngine: h.engine, eventWriter: writer }),
}));

import {
  askComputer, openPairingChat, readPairingProgress, removeIfUnused, removeUnusedPairingChats, repeatRequest, takeBackRequest,
} from "./pairing-chat";

/** An encrypted text from the chat, as the app writes it after decryption. */
const arrives = async (roomId: string, from: string, body: string) => {
  const event = happens(roomId, "m.room.message", from);
  const systemMeta = pairingSystemMeta({ roomId, senderId: from, isOwn: from === ME, body });
  await writer.writeMessage({
    eventId: event.event_id, roomId, senderId: from, timestamp: event.origin_server_ts,
    ...(systemMeta ? { type: MessageType.system, content: PAIRING_LINE_CONTENT, systemMeta } : { type: MessageType.text, content: body }),
  }, ME, null);
  return event.event_id;
};
const ask = async (roomId: string, expiresAt = Date.now() + 60_000) => askComputer(roomId, COMPUTER, CODE, expiresAt);
/** A chat with the computer that is used for something. */
const existingChat = async (theirs = "join", mine = "join") => {
  const roomId = `!${rooms.size + 1}:matrix.pocketnet.app`;
  rooms.set(roomId, { name: "#" + tetatetid(hex(ME), hex(COMPUTER)), members: new Map([[id(ME), mine], [id(COMPUTER), theirs]]), events: [] });
  happens(roomId, "m.room.create", ME, "");
  await arrives(roomId, ME, "What is the weather?");
  return roomId;
};

let logged: string[];
beforeEach(async () => {
  localStorage.clear();
  rooms.clear();
  chatStore.rooms = [];
  chatStore.activeRoomId = null;
  vi.clearAllMocks();
  logged = [];
  for (const level of ["error", "warn", "info", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map((a) => a instanceof Error ? a.message : JSON.stringify(a)).join(" ")); });
  }
  h = createOutboundHarness();
  await h.db.open();
  writer = new EventWriter(h.db as never, h.messages, h.rooms, new UserRepository(h.db as never));
  h.engine.onExpired = (clientId) => writer.deleteUnsentMessage(clientId, true);
});
afterEach(async () => {
  expect(logged.join("\n")).not.toContain(CODE);
  vi.restoreAllMocks();
  await disposeSyncEngineHarness(h);
});

describe("the chat to ask in", () => {
  it("is a new private one with one invitation when there is none", async () => {
    const roomId = await openPairingChat(COMPUTER);
    expect(matrix.createRoom).toHaveBeenCalledTimes(1);
    expect(matrix.createRoom.mock.calls[0][0]).toMatchObject({ visibility: "private", invite: [id(COMPUTER)] });
    expect(chatStore.addRoom).toHaveBeenCalledWith(expect.objectContaining({ id: roomId, isGroup: false }));
    expect(pairingRequestRooms()).toEqual([roomId]);
  });

  it("is the one there is, if the computer is in it", async () => {
    const roomId = await existingChat();
    expect(await openPairingChat(COMPUTER)).toBe(roomId);
    expect(matrix.createRoom).not.toHaveBeenCalled();
    expect(matrix.kick).not.toHaveBeenCalled();
  });

  it("is a new one if this PIN must not tell of the old one", async () => {
    const absent = await existingChat();
    await seedUnderSeparatePin([absent]);
    const roomId = await openPairingChat(COMPUTER);
    seedAccounts();
    bindHiddenChats(null);
    expect(roomId).not.toBe(absent);
  });

  it("is the one the computer invited this account to", async () => {
    const roomId = await existingChat("join", "invite");
    expect(await openPairingChat(COMPUTER)).toBe(roomId);
    expect(chatStore.acceptInvite).toHaveBeenCalledWith(roomId);
  });

  it("is a new one if the computer has left the old one, which stays", async () => {
    const old = await existingChat("leave");
    const roomId = await openPairingChat(COMPUTER);
    expect(roomId).not.toBe(old);
    expect(rooms.get(roomId)!.name).toBe("#" + tetatetid(hex(ME), hex(COMPUTER), 2));
    expect(rooms.get(old)!.members.get(id(ME))).toBe("join");
  });

  it("is the one where an invitation waits: the computer enters it once it shows a code", async () => {
    const waiting = await existingChat("invite");
    expect(await openPairingChat(COMPUTER)).toBe(waiting);
    expect(matrix.createRoom).not.toHaveBeenCalled();
  });

  it("is a new one if the invitation is from an earlier attempt: the old code waits there too", async () => {
    const first = await openPairingChat(COMPUTER);
    await ask(first);
    expect(await openPairingChat(COMPUTER)).not.toBe(first);
  });

  it.each(["expired", "refused", "used", "wrong", "later-version"])(
    "is a new one when the computer leaves after its refusal (%s)", async (reason) => {
      const first = await openPairingChat(COMPUTER);
      moves(first, COMPUTER, "join");
      await ask(first);
      await arrives(first, COMPUTER, `bastywin-pair-no:v1:${reason}\nNo.`);
      setTimeout(() => moves(first, COMPUTER, "leave"), 400);
      expect(await openPairingChat(COMPUTER)).not.toBe(first);
    });

  it("is the same one when the computer stays after its refusal", async () => {
    const first = await openPairingChat(COMPUTER);
    moves(first, COMPUTER, "join");
    await ask(first);
    await arrives(first, COMPUTER, "bastywin-pair-no:v1:used\nNo.");
    expect(await openPairingChat(COMPUTER)).toBe(first);
  });

  it("is the same one while the computer has not answered", async () => {
    const first = await openPairingChat(COMPUTER);
    moves(first, COMPUTER, "join");
    await ask(first);
    expect(await openPairingChat(COMPUTER)).toBe(first);
  });

  it("stays the usual chat after a refusal there", async () => {
    const roomId = await existingChat();
    await ask(roomId);
    await arrives(roomId, COMPUTER, "bastywin-pair-no:v1:expired\nToo old.");
    expect(await openPairingChat(COMPUTER)).toBe(roomId);
  });
});

describe("the question", () => {
  it("goes to this chat only, encrypted and once, and leaves no code behind", async () => {
    const other = await existingChat();
    rooms.get(other)!.name = "#" + tetatetid(hex(ME), hex(OTHER));
    rooms.get(other)!.members.delete(id(COMPUTER));
    const roomId = await openPairingChat(COMPUTER);
    const request = await ask(roomId);
    await waitUntilOpGone(h.db, request.clientId);

    expect(matrix.sendEncryptedText).toHaveBeenCalledTimes(1);
    const [sentTo, content] = matrix.sendEncryptedText.mock.calls[0];
    expect(sentTo).toBe(roomId);
    expect(content).toMatchObject({ msgtype: "m.encrypted" });
    expect(h.roomCrypto.encryptEvent).toHaveBeenCalledWith(`bastywin-pair:v1:${CODE}`);

    const kept = JSON.stringify([await h.db.messages.toArray(), await h.db.rooms.toArray(), await h.db.pendingOps.toArray(), { ...localStorage }]);
    expect(kept).not.toContain(CODE);
    expect(hasAskedForPairing(roomId)).toBe(true);
    expect(await readPairingProgress(request)).toMatchObject({ request: "sent", answer: null, computer: "invited" });
  });

  it("waits for the keys and is gone when its time is over", async () => {
    h.setCryptoPreset("keysLoading");
    const roomId = await openPairingChat(COMPUTER);
    const request = await ask(roomId);
    await waitTicks(5);
    expect(await readPairingProgress(request)).toMatchObject({ request: "waiting", waitsForKeys: true });
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + 60_001);
    // The outbox looks for the keys every three seconds.
    await waitUntilOpGone(h.db, request.clientId, 6_000);
    expect(await readPairingProgress(request)).toMatchObject({ request: "gone" });
    expect(matrix.sendEncryptedText).not.toHaveBeenCalled();
  });

  it("can be taken back while it waits", async () => {
    h.setCryptoPreset("keysLoading");
    const request = await ask(await openPairingChat(COMPUTER));
    expect(await takeBackRequest(request)).toBe(true);
    expect(await readPairingProgress(request)).toMatchObject({ request: "gone" });
    expect(await h.db.pendingOps.count()).toBe(0);
  });

  it("is repeated as it was after the outbox gave it up", async () => {
    matrix.sendEncryptedText.mockRejectedValue(networkFault("connection"));
    const request = await ask(await openPairingChat(COMPUTER));
    await h.db.pendingOps.where("clientId").equals(request.clientId).modify({ maxRetries: 1 });
    await kickOpDue(h, request.clientId);
    await waitUntilOpStatus(h.db, request.clientId, "failed");
    expect((await readPairingProgress(request)).request).toBe("failed");

    matrix.sendEncryptedText.mockImplementation(async (roomId) => happens(roomId, "m.room.message", ME).event_id);
    await repeatRequest(request);
    await waitUntilOpGone(h.db, request.clientId);
    expect((await readPairingProgress(request)).request).toBe("sent");
    // One transaction all the time: the server cannot take it twice.
    expect(new Set(matrix.sendEncryptedText.mock.calls.map((call) => call[2])).size).toBe(1);
    expect(await h.db.messages.count()).toBe(1);
  });

  it("goes on by itself after a fault of the network", async () => {
    matrix.sendEncryptedText.mockRejectedValueOnce(networkFault("connection"));
    const request = await ask(await openPairingChat(COMPUTER));
    await waitTicks(5);
    await h.engine.retryAllFailed("online");
    await waitUntilOpGone(h.db, request.clientId);
    expect((await readPairingProgress(request)).request).toBe("sent");
  });
});

describe("the answer", () => {
  const asked = async (roomId: string) => {
    const request = await ask(roomId);
    await waitUntilOpGone(h.db, request.clientId);
    return request;
  };

  it("counts with the words of the computer", async () => {
    const request = await asked(await openPairingChat(COMPUTER));
    moves(request.roomId, COMPUTER, "join");
    expect(await readPairingProgress(request)).toMatchObject({ answer: null, computer: "here" });
    await arrives(request.roomId, COMPUTER, "bastywin-pair-ok:v1\nThis phone can now give instructions.");
    expect((await readPairingProgress(request)).answer).toEqual({ answer: "ok", sentence: "This phone can now give instructions." });
  });

  it("counts from the computer only", async () => {
    const request = await asked(await openPairingChat(COMPUTER));
    await arrives(request.roomId, OTHER, "bastywin-pair-ok:v1\nhello");
    await arrives(request.roomId, ME, "bastywin-pair-ok:v1\nhello");
    expect((await readPairingProgress(request)).answer).toBeNull();
  });

  it("is not an earlier one, known or arriving late with the history", async () => {
    const roomId = await existingChat();
    await asked(roomId);
    await arrives(roomId, COMPUTER, "bastywin-pair-no:v1:expired\nToo old.");
    const lateTime = serverTime += 10;
    const request = await asked(roomId);
    expect((await readPairingProgress(request)).answer).toBeNull();

    // Said before the question, seen after it.
    await writer.writeMessage({
      eventId: "$late", roomId, senderId: COMPUTER, timestamp: lateTime, type: MessageType.system, content: PAIRING_LINE_CONTENT,
      systemMeta: pairingSystemMeta({ roomId, senderId: COMPUTER, isOwn: false, body: "bastywin-pair-no:v1:used" })!,
    }, ME, null);
    expect((await readPairingProgress(request)).answer).toBeNull();
    await readPairingProgress(request);
    expect(matrix.fetchRoomEvent).toHaveBeenCalledTimes(1);

    await arrives(roomId, COMPUTER, "bastywin-pair-ok:v1");
    expect((await readPairingProgress(request)).answer?.answer).toBe("ok");
  });

  it("is the last word of the computer", async () => {
    const request = await asked(await openPairingChat(COMPUTER));
    await arrives(request.roomId, COMPUTER, "bastywin-pair-no:v1:used\nfor another code");
    await arrives(request.roomId, COMPUTER, "bastywin-pair-ok:v1");
    expect((await readPairingProgress(request)).answer?.answer).toBe("ok");
  });
});

describe("a chat that came of nothing", () => {
  /** Asked, refused, and the computer has left. */
  const refused = async () => {
    const request = await ask(await openPairingChat(COMPUTER));
    await waitUntilOpGone(h.db, request.clientId);
    moves(request.roomId, COMPUTER, "join");
    await arrives(request.roomId, COMPUTER, "bastywin-pair-no:v1:expired\nToo old.");
    return request.roomId;
  };

  it("is removed once the computer has left", async () => {
    const roomId = await refused();
    expect(await removeIfUnused(roomId)).toBe("inUse");
    moves(roomId, COMPUTER, "leave");
    expect(await removeIfUnused(roomId)).toBe("removed");
    expect(chatStore.removeRoom).toHaveBeenCalledWith(roomId);
    expect(pairingRequestRooms()).toEqual([]);
    expect(matrix.kick).not.toHaveBeenCalled();
  });

  it("is removed with its invitation if the computer never entered", async () => {
    const roomId = await openPairingChat(COMPUTER);
    expect(await removeIfUnused(roomId)).toBe("removed");
    expect(matrix.kick).toHaveBeenCalledWith(roomId, id(COMPUTER));
    expect(chatStore.removeRoom).toHaveBeenCalledTimes(1);
  });

  it("stays while the person has it open", async () => {
    const roomId = await openPairingChat(COMPUTER);
    chatStore.activeRoomId = roomId;
    expect(await removeIfUnused(roomId)).toBe("kept");
  });

  it.each([
    ["a text", async (roomId: string) => { await arrives(roomId, ME, "Hello?"); }],
    ["a text only the server knows", async (roomId: string) => { happens(roomId, "m.room.message", COMPUTER); }],
    ["an unsent text", async (roomId: string) => { await h.messages.createLocal({ roomId, senderId: ME, content: "Hello?" }); }],
    ["a call", async (roomId: string) => { happens(roomId, "m.call.invite", ME); }],
    ["a connection that worked once", async (roomId: string) => { await arrives(roomId, COMPUTER, "bastywin-pair-ok:v1"); }],
    ["a cleared history", async (roomId: string) => { await h.db.rooms.update(roomId, { clearedAtTs: 5 }); }],
    ["a history that is not whole", async (roomId: string) => { rooms.get(roomId)!.events.splice(0, 1); }],
    ["no way to ask the server", async () => { matrix.fetchTokenBefore.mockRejectedValueOnce(new Error("offline")); }],
    ["a third person", async (roomId: string) => { moves(roomId, OTHER, "leave"); }],
  ])("is kept with %s", async (_what, change) => {
    const roomId = await refused();
    await change(roomId);
    moves(roomId, COMPUTER, "leave");
    expect(await removeIfUnused(roomId)).toBe("kept");
    expect(chatStore.removeRoom).not.toHaveBeenCalled();
  });

  it("is found again at the next attempt, whichever computer it was", async () => {
    const dead = await refused();
    moves(dead, COMPUTER, "leave");
    const talk = await existingChat("leave");
    rememberPairingRequest(talk);
    const current = await openPairingChat(COMPUTER);
    rememberPairingRequest("!unknown:matrix.pocketnet.app");
    await removeUnusedPairingChats(current);
    expect(chatStore.removeRoom.mock.calls).toEqual([[dead]]);
    expect(rooms.get(current)!.members.get(id(ME))).toBe("join");
  });
});
