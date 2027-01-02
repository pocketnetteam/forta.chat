// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestingPinia } from "@pinia/testing";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { setActivePinia } from "pinia";
import { useChatStore } from "@/entities/chat";
import { chatsToHide } from "@/features/hidden-chats";
import { bindHiddenChats, hideChats, isHiddenChat } from "@/shared/lib/hidden-chats";
import { makeMsg, makeRoom } from "@/test-utils";
import { ANNA, seedAccounts } from "@/test-utils/locked-app";
import ContactList from "./ContactList.vue";

/** Shows every row: happy-dom has no sizes to tell which ones are visible. */
vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h } = await import("vue");
  const RecycleScroller = defineComponent({
    props: { items: { type: Array, required: true } },
    setup: (props, { slots }) => () => h("div", props.items.map((item) => slots.default?.({ item }))),
  });
  return { RecycleScroller };
});

enableAutoUnmount(afterEach);
const show = async (filter: "all" | "personal" | "hidden"): Promise<VueWrapper> => {
  const wrapper = mount(ContactList, {
    props: { filter },
    global: { stubs: { UserAvatar: true, Avatar: true, teleport: true } },
  });
  await flushPromises();
  return wrapper;
};
const names = (wrapper: VueWrapper): string[] =>
  ["Anna group", "Work group", "Family group"].filter((name) => wrapper.text().includes(name));
const menuOf = async (wrapper: VueWrapper, name: string): Promise<string[]> => {
  await wrapper.findAll("button").find((row) => row.text().includes(name))!.trigger("contextmenu");
  return wrapper.findAll("[role=menuitem]").map((item) => item.text());
};
const choose = (wrapper: VueWrapper, label: string) =>
  wrapper.findAll("[role=menuitem]").find((item) => item.text() === label)!.trigger("click");

beforeEach(() => {
  seedAccounts();
  setActivePinia(createTestingPinia({ stubActions: false }));
  bindHiddenChats(ANNA.address);
  useChatStore().rooms = ["Anna", "Work", "Family"].map((name, i) => makeRoom({
    id: `!${name}:s`, name: `${name} group`, isGroup: true, unreadCount: 0,
    lastMessage: makeMsg({ roomId: `!${name}:s`, content: "hello", timestamp: 100 - i }),
  }));
});
afterEach(() => {
  chatsToHide.value = null;
  bindHiddenChats(null);
});

describe("hidden chats in the list", () => {
  it("are in the folder and in no tab", async () => {
    hideChats(["!Work:s"]);
    expect(names(await show("all"))).toEqual(["Anna group", "Family group"]);
    expect(names(await show("hidden"))).toEqual(["Work group"]);
  });

  it("are hidden from the menu of a chat, and the list follows at once", async () => {
    const list = await show("all");
    expect(await menuOf(list, "Work group")).toContain("Hide chat");
    await choose(list, "Hide chat");
    expect(chatsToHide.value).toEqual(["!Work:s"]); // no PIN: the question comes first
    hideChats(chatsToHide.value!);
    await flushPromises();
    expect(names(list)).toEqual(["Anna group", "Family group"]);
  });

  it("come back from the menu in the folder", async () => {
    hideChats(["!Work:s", "!Anna:s"]);
    const folder = await show("hidden");
    expect(await menuOf(folder, "Work group")).toEqual(expect.arrayContaining(["Unhide chat"]));
    await choose(folder, "Unhide chat");
    await flushPromises();
    expect([isHiddenChat("!Work:s"), names(folder)]).toEqual([false, ["Anna group"]]);
  });

  it("leave an empty folder that says so", async () => {
    expect((await show("hidden")).text()).toMatch(/hidden/i);
  });
});
