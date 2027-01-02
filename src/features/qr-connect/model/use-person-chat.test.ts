import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, reactive, ref, type EffectScope } from "vue";
import type { UserLookup } from "@/entities/user";
import type { DirectRoom } from "@/features/contacts/model/direct-room";

const auth = reactive({ matrixReady: true });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const chatStore = reactive({ rooms: [] as { id: string }[] });
vi.mock("@/entities/chat", () => ({ useChatStore: () => chatStore }));
const matrix = {
  matrixId: (hex: string) => `@${hex}:test`,
  isMatrixUserIgnored: vi.fn((_id: string) => false),
  unignoreMatrixUser: vi.fn(async (_id: string) => undefined),
};
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => matrix }));
const getOrCreateRoom = vi.fn<(address: string) => Promise<string | null>>();
vi.mock("@/features/contacts", () => ({ useContacts: () => ({ getOrCreateRoom }) }));
const waitForDirectRooms = vi.fn<(address: string) => Promise<DirectRoom[]>>();
vi.mock("@/features/contacts/model/direct-room", () => ({ waitForDirectRooms }));
const isOnline = ref(true);
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline }) }));
vi.mock("@/shared/lib/hidden-chats", () => ({ isOutOfSight: (roomId: string) => roomId === "!hidden:test" }));

const { usePersonChat } = await import("./use-person-chat");

const ANNA = "PAnna";
const ANNA_ID = "@50416e6e61:test";
const account = ref<UserLookup | "loading">("found");
const onOpen = vi.fn();
let scope: EffectScope;
const openCard = () => scope.run(() => usePersonChat(ANNA, account, onOpen))!;
const settle = () => vi.advanceTimersByTimeAsync(0);
/** Longer than anything here waits. */
const waitLong = () => vi.advanceTimersByTimeAsync(300_000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  auth.matrixReady = true;
  isOnline.value = true;
  account.value = "found";
  chatStore.rooms = [];
  matrix.isMatrixUserIgnored.mockReturnValue(false);
  matrix.unignoreMatrixUser.mockResolvedValue(undefined);
  waitForDirectRooms.mockResolvedValue([]);
  getOrCreateRoom.mockResolvedValue("!new:test");
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

describe("a chat that is there already", () => {
  it("opens by itself, without anything being sent", async () => {
    chatStore.rooms = [{ id: "!old:test" }];
    waitForDirectRooms.mockResolvedValue([{ roomId: "!old:test", mine: "join", theirs: "join" }]);
    openCard();
    await settle();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("!old:test");
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("opens when they have not answered the invitation yet", async () => {
    chatStore.rooms = [{ id: "!old:test" }];
    waitForDirectRooms.mockResolvedValue([{ roomId: "!old:test", mine: "join", theirs: "invite" }]);
    openCard();
    await settle();
    expect(onOpen).toHaveBeenCalledWith("!old:test");
  });

  it("opens as soon as the chats are known after a start", async () => {
    auth.matrixReady = false;
    openCard();
    await settle();
    expect(waitForDirectRooms).not.toHaveBeenCalled();
    chatStore.rooms = [{ id: "!old:test" }];
    waitForDirectRooms.mockResolvedValue([{ roomId: "!old:test", mine: "join", theirs: "join" }]);
    auth.matrixReady = true;
    await settle();
    expect(onOpen).toHaveBeenCalledWith("!old:test");
  });

  it.each([
    ["they invited me: joining would tell them", { roomId: "!old:test", mine: "invite", theirs: "join" }, true],
    ["they left it: it takes a new invitation", { roomId: "!old:test", mine: "join", theirs: "leave" }, true],
    ["it is not on the list, for example deleted here", { roomId: "!old:test", mine: "join", theirs: "join" }, false],
    ["it is hidden: the card would tell about it", { roomId: "!hidden:test", mine: "join", theirs: "join" }, true],
  ])("waits for the tap when %s", async (_why, room, isListed) => {
    if (isListed) chatStore.rooms = [{ id: room.roomId }];
    waitForDirectRooms.mockResolvedValue([room]);
    getOrCreateRoom.mockResolvedValue(room.roomId);
    const card = openCard();
    await waitLong();
    expect(onOpen).not.toHaveBeenCalled();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
    card.ask();
    await settle();
    expect(getOrCreateRoom).toHaveBeenCalledExactlyOnceWith(ANNA);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(room.roomId);
  });

  it("does not open over a screen that was closed meanwhile", async () => {
    chatStore.rooms = [{ id: "!old:test" }];
    waitForDirectRooms.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve([{ roomId: "!old:test", mine: "join", theirs: "join" }]), 1_000);
    }));
    openCard();
    await settle();
    scope.stop();
    await waitLong();
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("somebody new", () => {
  it("is not invited before the tap on Message, whatever happens", async () => {
    openCard();
    await waitLong();
    isOnline.value = false;
    await waitLong();
    isOnline.value = true;
    auth.matrixReady = false;
    await waitLong();
    auth.matrixReady = true;
    await waitLong();
    scope.stop();
    await waitLong();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("is invited once by the tap, and the chat opens", async () => {
    const card = openCard();
    await settle();
    card.ask();
    card.ask();
    expect(card.state.isAsked).toBe(true);
    await settle();
    expect(getOrCreateRoom).toHaveBeenCalledExactlyOnceWith(ANNA);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("!new:test");
    expect(card.state.isAsked).toBe(false);
  });

  it.each([
    ["the network", () => { isOnline.value = false; }, () => { isOnline.value = true; }],
    ["the chat server", () => { auth.matrixReady = false; }, () => { auth.matrixReady = true; }],
    ["the profile", () => { account.value = "loading"; }, () => { account.value = "found"; }],
  ])("is invited later when the tap came before %s", async (_what, before, after) => {
    before();
    const card = openCard();
    card.ask();
    await waitLong();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
    expect(card.state.isAsked).toBe(true);
    after();
    await settle();
    expect(getOrCreateRoom).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("!new:test");
  });

  it("is not invited after all when the card is closed before that", async () => {
    isOnline.value = false;
    openCard().ask();
    await settle();
    scope.stop();
    isOnline.value = true;
    await waitLong();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("is not invited when the card is closed while the chats are still being loaded", async () => {
    waitForDirectRooms.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve([]), 5_000); }));
    openCard().ask();
    await vi.advanceTimersByTimeAsync(2_000);
    scope.stop();
    await waitLong();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("can be written to by the address alone when the profile does not load", async () => {
    account.value = "unavailable";
    openCard().ask();
    await settle();
    expect(getOrCreateRoom).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "deleted"] as const)("cannot be written to when the account is %s, not even later by itself", async (answer) => {
    account.value = "loading";
    const card = openCard();
    card.ask();
    account.value = answer;
    await settle();
    expect(card.state.isAsked).toBe(false);
    account.value = "found";
    await waitLong();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("can be tried again when it failed", async () => {
    getOrCreateRoom.mockResolvedValueOnce(null);
    const card = openCard();
    card.ask();
    await settle();
    expect(card.state).toMatchObject({ hasFailed: true, isAsked: false });
    expect(onOpen).not.toHaveBeenCalled();
    card.ask();
    expect(card.state.hasFailed).toBe(false);
    await settle();
    expect(onOpen).toHaveBeenCalledWith("!new:test");
  });
});

describe("somebody who is blocked", () => {
  beforeEach(() => {
    matrix.isMatrixUserIgnored.mockImplementation((id) => id === ANNA_ID);
    chatStore.rooms = [{ id: "!old:test" }];
    waitForDirectRooms.mockResolvedValue([{ roomId: "!old:test", mine: "join", theirs: "join" }]);
  });

  it("stays blocked: no chat opens, and none is made", async () => {
    const card = openCard();
    card.ask();
    await waitLong();
    expect(card.state.isBlocked).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
    expect(getOrCreateRoom).not.toHaveBeenCalled();
  });

  it("can be written to after unblocking", async () => {
    getOrCreateRoom.mockResolvedValue("!old:test");
    const card = openCard();
    await settle();
    await card.unblock();
    expect(matrix.unignoreMatrixUser).toHaveBeenCalledExactlyOnceWith(ANNA_ID);
    expect(card.state).toMatchObject({ isBlocked: false, hasFailed: false, isUnblocking: false });
    expect(onOpen).not.toHaveBeenCalled();
    card.ask();
    await settle();
    expect(onOpen).toHaveBeenCalledWith("!old:test");
  });

  it("is still blocked when the server did not agree", async () => {
    matrix.unignoreMatrixUser.mockRejectedValue(new Error("offline"));
    const card = openCard();
    await settle();
    await card.unblock();
    expect(card.state).toMatchObject({ isBlocked: true, hasFailed: true, isUnblocking: false });
  });
});
