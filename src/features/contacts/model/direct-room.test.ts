import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hexEncode, tetatetid } from "@/shared/lib/matrix/functions";

const ME = "PMyAddress123456789012345678901234";
const ANNA = "PAnnaXy1234567890123456789012345AB";
/** The first seven characters are the same: so is the alias of the chat. */
const LOOKALIKE = "PAnnaXyZ876543210987654321098765CD";

const hex = (address: string) => hexEncode(address).toLowerCase();
const matrixId = (address: string) => `@${hex(address)}:matrix.pocketnet.app`;
const aliasOf = (address: string, version?: number) => tetatetid(hex(ME), hex(address), version)!;

interface FakeRoom { id: string; name: string; alias: string | null; joinRule: string; members: Map<string, string>; active: number }

/** A small homeserver: rooms, aliases and who is where. */
const server = {
  rooms: new Map<string, FakeRoom>(),
  aliases: new Map<string, string>(),
  /** Rooms the SDK has not got from /sync. */
  unknown: new Set<string>(),
  foreignAliases: new Set<string>(),
  add(id: string, alias: string, members: Record<string, string>, more: Partial<FakeRoom> = {}) {
    this.rooms.set(id, {
      id, name: "#" + alias, alias: `#${alias}:matrix.pocketnet.app`, joinRule: "invite",
      members: new Map(Object.entries(members)), active: 0, ...more,
    });
    this.aliases.set(`#${alias}:matrix.pocketnet.app`, id);
  },
};

const matrix = {
  hasAllRooms: vi.fn(() => true),
  isChatsReady: vi.fn(() => true),
  getUserId: vi.fn<() => string | null>(() => matrixId(ME)),
  getRooms: () => [...server.rooms.values()].filter((r) => !server.unknown.has(r.id)).map((r) => ({
    roomId: r.id, name: r.name, selfMembership: r.members.get(matrixId(ME)) ?? "leave",
    getCanonicalAlias: () => r.alias, getJoinRule: () => r.joinRule, getLastActiveTimestamp: () => r.active,
    getMembers: () => [...r.members].map(([userId, membership]) => ({ userId, membership })),
  })),
  getRoom: () => null,
  createRoom: vi.fn(async (opts: { room_alias_name: string; name: string; invite: string[] }) => {
    const alias = `#${opts.room_alias_name}:matrix.pocketnet.app`;
    if (server.aliases.has(alias)) throw { errcode: "M_ROOM_IN_USE" };
    const id = `!new${server.rooms.size}:matrix.pocketnet.app`;
    server.add(id, opts.room_alias_name, { [matrixId(ME)]: "join", [opts.invite[0]]: "invite" });
    return { room_id: id };
  }),
  joinRoom: vi.fn(async (alias: string) => {
    const room = server.rooms.get(server.aliases.get(alias) ?? "");
    if (!room || (room.joinRule !== "public" && !["invite", "join"].includes(room.members.get(matrixId(ME)) ?? ""))) throw new Error("403");
    room.members.set(matrixId(ME), "join");
    return { roomId: room.id };
  }),
  fetchRoomState: vi.fn(async (id: string) => {
    const room = server.rooms.get(id)!;
    return [
      { type: "m.room.name", state_key: "", content: { name: room.name } },
      { type: "m.room.join_rules", state_key: "", content: { join_rule: room.joinRule } },
      ...[...room.members].map(([state_key, membership]) => ({ type: "m.room.member", state_key, content: { membership } })),
    ];
  }),
  leaveRoom: vi.fn(async (id: string) => { server.rooms.get(id)!.members.set(matrixId(ME), "leave"); }),
  deleteAlias: vi.fn(async (alias: string) => !server.foreignAliases.has(alias) && server.aliases.delete(alias)),
  setPowerLevel: vi.fn(),
  invite: vi.fn(),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));

const chatStore = { rooms: [] as { id: string }[], addRoom: vi.fn() };
vi.mock("@/entities/chat", () => ({ useChatStore: () => chatStore }));
const users: Record<string, { name: string }> = {};
vi.mock("@/entities/user", () => ({ useUserStore: () => ({ getUser: (address: string) => users[address] }) }));

import { createDirectRoom, findDirectRooms, putOnList, waitForDirectRooms } from "./direct-room";

beforeEach(() => {
  server.rooms.clear();
  server.aliases.clear();
  server.unknown.clear();
  server.foreignAliases.clear();
  vi.clearAllMocks();
  matrix.getUserId.mockReturnValue(matrixId(ME));
  matrix.hasAllRooms.mockReturnValue(true);
  chatStore.rooms = [];
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

const chat = (id: string, address: string, theirs = "join", mine = "join", more: Partial<FakeRoom> = {}) =>
  server.add(id, aliasOf(address), { [matrixId(ME)]: mine, [matrixId(address)]: theirs }, more);

describe("findDirectRooms", () => {
  it("knows the alias is shared by addresses that begin alike", () => {
    expect(aliasOf(LOOKALIKE)).toBe(aliasOf(ANNA));
    expect(aliasOf("PAnna" + LOOKALIKE.slice(6))).not.toBe(aliasOf(ANNA));
  });

  it("never takes the chat with a look-alike address for the chat asked for", () => {
    chat("!lookalike", LOOKALIKE);
    expect(findDirectRooms(ANNA)).toEqual([]);
    expect(findDirectRooms(LOOKALIKE)).toEqual([{ roomId: "!lookalike", mine: "join", theirs: "join" }]);
  });

  it("finds a chat under a later version of the alias", () => {
    server.add("!v3", aliasOf(ANNA, 3), { [matrixId(ME)]: "join", [matrixId(ANNA)]: "join" });
    expect(findDirectRooms(ANNA)[0]?.roomId).toBe("!v3");
  });

  it("skips groups, public rooms, rooms with a third person and rooms I have left", () => {
    const both = { [matrixId(ME)]: "join", [matrixId(ANNA)]: "join" };
    server.add("!group", "x", both, { name: "Friends", alias: null });
    server.add("!public", aliasOf(ANNA), both, { joinRule: "public" });
    server.add("!third", aliasOf(ANNA), { ...both, [matrixId(LOOKALIKE)]: "invite" });
    chat("!gone", ANNA, "join", "leave");
    expect(findDirectRooms(ANNA)).toEqual([]);
  });

  it("does not mind a third person who has left", () => {
    server.add("!old", aliasOf(ANNA), { [matrixId(ME)]: "join", [matrixId(ANNA)]: "join", [matrixId(LOOKALIKE)]: "leave" });
    expect(findDirectRooms(ANNA)[0]?.roomId).toBe("!old");
  });

  it("puts the chat where they are first, then the newest", () => {
    chat("!left", ANNA, "leave", "join", { active: 9 });
    chat("!invited", ANNA, "invite", "join", { active: 8 });
    chat("!older", ANNA, "join", "join", { active: 1 });
    chat("!newer", ANNA, "join", "join", { active: 2 });
    chat("!theirInvitation", ANNA, "join", "invite", { active: 7 });
    chat("!deadInvitation", ANNA, "leave", "invite", { active: 7 });
    expect(findDirectRooms(ANNA).map((r) => r.roomId)).toEqual(["!newer", "!older", "!invited", "!theirInvitation", "!left"]);
  });

  it("finds nothing for oneself or before the chat server knows us", () => {
    expect(findDirectRooms(ME)).toEqual([]);
    chat("!a", ANNA);
    matrix.getUserId.mockReturnValue(null);
    expect(findDirectRooms(ANNA)).toEqual([]);
  });
});

describe("waitForDirectRooms, while the SDK still gets its chats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    matrix.hasAllRooms.mockReturnValue(false);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("waits for a chat that is not there yet", async () => {
    chat("!old", ANNA, "leave");
    const rooms = waitForDirectRooms(ANNA);
    await vi.advanceTimersByTimeAsync(5_000);
    chat("!theirs", ANNA);
    await vi.advanceTimersByTimeAsync(250);
    expect((await rooms).map((r) => r.roomId)).toEqual(["!theirs", "!old"]);
  });

  it("takes a chat they are in at once, and none once all are known", async () => {
    chat("!theirs", ANNA);
    expect((await waitForDirectRooms(ANNA))[0].roomId).toBe("!theirs");
    const none = waitForDirectRooms(LOOKALIKE);
    matrix.hasAllRooms.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(await none).toEqual([]);
  });

  it("does not wait for ever, and then frees no alias", async () => {
    const rooms = waitForDirectRooms(ANNA);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await rooms).toEqual([]);
    await expect(createDirectRoom(ANNA, { canRejoin: false })).rejects.toThrow("not all chats");
    expect(matrix.createRoom).not.toHaveBeenCalled();
  });

  it("frees no alias before the first answer of /sync is here", async () => {
    matrix.hasAllRooms.mockReturnValue(true);
    matrix.isChatsReady.mockReturnValueOnce(false);
    await expect(createDirectRoom(ANNA, { canRejoin: false })).rejects.toThrow("not all chats");
    expect(matrix.createRoom).not.toHaveBeenCalled();
  });
});

describe("createDirectRoom", () => {
  it("makes a private chat under the alias older clients look for, with one invitation", async () => {
    expect(await createDirectRoom(ANNA)).toBe("!new0:matrix.pocketnet.app");
    expect(matrix.createRoom).toHaveBeenCalledWith({
      room_alias_name: aliasOf(ANNA), visibility: "private", invite: [matrixId(ANNA)], name: "#" + aliasOf(ANNA),
      initial_state: [{ type: "m.set.encrypted", state_key: "", content: { encrypted: true } }],
    });
  });

  it("leaves the chat with a look-alike address alone and takes the next alias", async () => {
    chat("!lookalike", LOOKALIKE);
    const roomId = await createDirectRoom(ANNA);
    expect(server.rooms.get(roomId!)?.name).toBe("#" + aliasOf(ANNA, 2));
    expect(server.aliases.get(`#${aliasOf(ANNA)}:matrix.pocketnet.app`)).toBe("!lookalike");
    expect(matrix.joinRoom).not.toHaveBeenCalled();
    expect(matrix.deleteAlias).not.toHaveBeenCalled();
  });

  it("enters our chat again that this device does not know", async () => {
    chat("!known", ANNA, "join", "invite");
    server.unknown.add("!known");
    expect(await createDirectRoom(ANNA)).toBe("!known");
  });

  it("does not stay in a public room a stranger put under the alias", async () => {
    server.add("!trap", aliasOf(ANNA), { "@stranger:matrix.pocketnet.app": "join", [matrixId(ANNA)]: "invite" }, { joinRule: "public" });
    server.unknown.add("!trap");
    server.foreignAliases.add(`#${aliasOf(ANNA)}:matrix.pocketnet.app`);
    const roomId = await createDirectRoom(ANNA);
    expect(matrix.leaveRoom).toHaveBeenCalledWith("!trap");
    expect(server.rooms.get(roomId!)?.name).toBe("#" + aliasOf(ANNA, 2));
  });

  it("frees the alias of a chat nobody can enter any more", async () => {
    chat("!dead", ANNA, "leave", "leave");
    const roomId = await createDirectRoom(ANNA);
    expect(server.rooms.get(roomId!)).toMatchObject({ name: "#" + aliasOf(ANNA) });
    expect(matrix.deleteAlias).toHaveBeenCalledWith(`#${aliasOf(ANNA)}:matrix.pocketnet.app`);
  });

  it("never enters an old room by its alias when a new one is asked for", async () => {
    chat("!known", ANNA, "join", "invite");
    server.unknown.add("!known");
    const roomId = await createDirectRoom(ANNA, { canRejoin: false });
    expect(roomId).not.toBe("!known");
    expect(matrix.joinRoom).not.toHaveBeenCalled();
  });

  it("reports a failure of the server and makes no chat with oneself", async () => {
    expect(await createDirectRoom(ME)).toBeNull();
    matrix.createRoom.mockRejectedValueOnce(new Error("offline"));
    await expect(createDirectRoom(ANNA)).rejects.toThrow("offline");
  });
});

describe("putOnList", () => {
  it("shows the chat with the name known so far, else with the address", () => {
    putOnList("!a", ANNA);
    expect(chatStore.addRoom).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "!a", name: ANNA, avatar: `__pocketnet__:${ANNA}`, isGroup: false, members: [hex(ME), hex(ANNA)],
    }));
    users[ANNA] = { name: "Anna" };
    putOnList("!a", ANNA);
    expect(chatStore.addRoom).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Anna" }));
  });

  it("leaves a chat that is on the list as it is, and makes none with oneself", () => {
    chatStore.rooms = [{ id: "!a" }];
    putOnList("!a", ANNA);
    putOnList("!b", ME);
    expect(chatStore.addRoom).not.toHaveBeenCalled();
  });
});
