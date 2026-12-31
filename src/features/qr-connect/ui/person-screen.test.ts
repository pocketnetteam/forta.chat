// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { nextTick, reactive, ref } from "vue";

const ANNA = "PFriend123456789012345678901234567";
const auth = reactive({ matrixReady: true });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const getLocalAlias = vi.fn<(address: string) => string | null>();
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ getLocalAlias }) }));
const getUser = vi.fn<(address: string) => { name: string } | undefined>();
vi.mock("@/entities/user", () => ({
  useUserStore: () => ({ getUser }),
  UserAvatar: { props: ["address"], template: "<i data-avatar>{{ address }}</i>" },
}));
const isOnline = ref(true);
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline }) }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const account = ref("found");
vi.mock("../model/use-account-lookup", () => ({ useAccountLookup: () => account }));
const state = reactive({ isBlocked: false, isAsked: false, isUnblocking: false, hasFailed: false });
const ask = vi.fn();
const unblock = vi.fn();
let openChat: (roomId: string) => void;
vi.mock("../model/use-person-chat", () => ({
  usePersonChat: (_address: string, _account: unknown, onOpen: typeof openChat) => {
    openChat = onOpen;
    return { state, ask, unblock };
  },
}));

const { default: PersonScreen } = await import("./PersonScreen.vue");

const open = () => mount(PersonScreen, { props: { address: ANNA }, attachTo: document.body });
type Screen = ReturnType<typeof open>;
const button = (screen: Screen) => screen.get(".sticky button");
const note = (screen: Screen) => screen.get('[role="status"]').text();

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  auth.matrixReady = true;
  isOnline.value = true;
  account.value = "found";
  getLocalAlias.mockReturnValue(null);
  getUser.mockReturnValue({ name: "Anna" });
  Object.assign(state, { isBlocked: false, isAsked: false, isUnblocking: false, hasFailed: false });
});

describe("the card of a person", () => {
  it("shows who it is and does nothing before the tap on Message", async () => {
    const screen = open();
    expect(screen.get("[data-avatar]").text()).toBe(ANNA);
    expect(screen.get("h2").text()).toBe("Anna");
    expect(screen.text()).toContain(ANNA);
    expect(note(screen)).toBe("");
    expect(ask).not.toHaveBeenCalled();
    expect(button(screen).text()).toBe("person.message");
    await button(screen).trigger("click");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("uses the name this person gave them, with their own one under it", () => {
    getLocalAlias.mockReturnValue("Anna from work");
    const screen = open();
    expect(screen.get("h2").text()).toBe("Anna from work");
    expect(screen.get("h2 + p").text()).toBe("Anna");
  });

  it("can be used before the name has arrived", () => {
    getUser.mockReturnValue(undefined);
    account.value = "loading";
    const screen = open();
    expect(screen.find("h2").exists()).toBe(false);
    expect(screen.find(".animate-pulse").exists()).toBe(true);
    expect(button(screen).attributes("disabled")).toBeUndefined();
  });

  it("hands on the chat that opens, and Back", async () => {
    const screen = open();
    openChat("!anna:test");
    expect(screen.emitted("openChat")).toEqual([["!anna:test"]]);
    await screen.get('[aria-label="common.close"]').trigger("click");
    expect(screen.emitted("back")).toHaveLength(1);
  });
});

describe("the card says why", () => {
  it.each([
    ["there is nobody", { account: "missing" }, "pairing.accountMissing"],
    ["the account is deleted", { account: "deleted" }, "person.deleted"],
  ])("Message cannot be tapped when %s", (_name, given, text) => {
    account.value = given.account;
    const screen = open();
    expect(note(screen)).toBe(text);
    expect(button(screen).attributes("disabled")).toBeDefined();
  });

  it("the address has to be compared when the profile does not load", () => {
    account.value = "unavailable";
    const screen = open();
    expect(note(screen)).toBe("person.unavailable");
    expect(button(screen).attributes("disabled")).toBeUndefined();
  });

  it("the chat opens later", async () => {
    isOnline.value = false;
    const screen = open();
    expect(note(screen)).toBe("pairing.noNetwork");
    state.isAsked = true;
    await nextTick();
    expect(note(screen)).toBe("person.waitsForNetwork");
    expect(button(screen).text()).toBe("person.opening");
    expect(button(screen).attributes()).toMatchObject({ "aria-busy": "true", disabled: "" });
    isOnline.value = true;
    auth.matrixReady = false;
    await nextTick();
    expect(note(screen)).toBe("pairing.chatServer");
    auth.matrixReady = true;
    await nextTick();
    expect(note(screen)).toBe("");
  });

  it("it did not work, and lets the person try again", () => {
    state.hasFailed = true;
    const screen = open();
    expect(note(screen)).toBe("person.failed");
    expect(button(screen).attributes("disabled")).toBeUndefined();
  });

  it("a blocked person has to be unblocked first", async () => {
    state.isBlocked = true;
    const screen = open();
    expect(note(screen)).toBe("person.blocked");
    expect(button(screen).text()).toBe("chatInfo.unblockUser");
    await button(screen).trigger("click");
    expect(unblock).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    state.hasFailed = true;
    await nextTick();
    expect(note(screen)).toBe("person.unblockFailed");
  });
});
