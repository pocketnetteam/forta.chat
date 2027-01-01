// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";

type Room = { id: string; unreadCount: number };
const h = vi.hoisted(() => ({
  chat: null as unknown as { hiddenRooms: { id: string; unreadCount: number }[]; mutedRoomIds: Set<string> },
}));
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.chat }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: null }) }));
vi.mock("@/shared/lib/haptics", () => ({ hapticImpact: async () => undefined }));

import {
  bindHiddenChats,
  changeHiddenFolder,
  hiddenFolderOpen,
  hiddenFolderSettings,
  setHiddenFolderOpen,
} from "@/shared/lib/hidden-chats";
import { pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import { ANNA, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import HiddenChatsRow from "../HiddenChatsRow.vue";
import HiddenChatsSection from "../HiddenChatsSection.vue";
import HiddenChatsSettings from "../HiddenChatsSettings.vue";

enableAutoUnmount(afterEach);
const byId = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);
const room = (id: string, unreadCount = 0): Room => ({ id, unreadCount });

beforeEach(() => {
  setActivePinia(createPinia());
  seedAccounts();
  bindHiddenChats(ANNA.address);
  h.chat = reactive({ hiddenRooms: [room("!a:s")], mutedRoomIds: new Set<string>() });
});
afterEach(() => {
  pinPrompt.value?.answer(false);
  setHiddenFolderOpen(false);
  bindHiddenChats(null);
  document.body.innerHTML = "";
});

describe("the row above the list", () => {
  let area: HTMLElement;
  const show = (): VueWrapper => mount(HiddenChatsRow, { props: { area }, global: { stubs: { transition: false } } });
  const pull = async (): Promise<void> => {
    for (const [type, clientY] of [["touchstart", 100], ["touchmove", 200]] as const) {
      area.dispatchEvent(Object.assign(new Event(type), { touches: [{ clientX: 0, clientY }] }));
    }
    await flushPromises();
  };
  beforeEach(() => { area = document.body.appendChild(document.createElement("div")); });

  it("appears when the list is pulled down, and opens the folder", async () => {
    const wrapper = show();
    expect(byId(wrapper, "hidden-chats-row").exists()).toBe(false);
    await pull();
    await byId(wrapper, "hidden-chats-row").trigger("click");
    await flushPromises();
    expect(hiddenFolderOpen.value).toBe(true);
    expect(byId(wrapper, "hidden-chats-row").exists()).toBe(false);
  });

  it("counts the chats with something unread, without the muted ones", async () => {
    h.chat.hiddenRooms = [room("!a:s", 7), room("!b:s", 1), room("!c:s"), room("!muted:s", 3)];
    h.chat.mutedRoomIds = new Set(["!muted:s"]);
    const wrapper = show();
    await pull();
    const row = byId(wrapper, "hidden-chats-row");
    expect(row.text()).toMatch(/2$/);
    expect(row.attributes("aria-label")).toContain("2");
    h.chat.hiddenRooms = [room("!muted:s", 3)];
    await flushPromises();
    expect(byId(wrapper, "hidden-chats-row").text()).not.toMatch(/\d/);
  });

  it("never appears with a secret code, nor where nothing is hidden", async () => {
    const wrapper = show();
    changeHiddenFolder({ code: "*green7" });
    await pull();
    expect(byId(wrapper, "hidden-chats-row").exists()).toBe(false);
    changeHiddenFolder({ code: null });
    h.chat.hiddenRooms = [];
    await pull();
    expect(byId(wrapper, "hidden-chats-row").exists()).toBe(false);
  });

  it("goes at once when a code is chosen while it is shown", async () => {
    const wrapper = show();
    await pull();
    changeHiddenFolder({ code: "*green7" });
    await flushPromises();
    expect(byId(wrapper, "hidden-chats-row").exists()).toBe(false);
  });
});

describe("the block in the settings", () => {
  const show = (): VueWrapper => mount(HiddenChatsSection);

  it("says the same with a secret code as with nothing hidden at all", () => {
    changeHiddenFolder({ code: "*green7" });
    const withCode = show().html();
    changeHiddenFolder({ code: null });
    h.chat.hiddenRooms = [];
    expect(show().html()).toBe(withCode);
    expect(withCode).not.toContain("hidden-chats-open");
  });

  it("looks the same with a PIN, hidden chats or none, and asks for the PIN", async () => {
    await seedWithPin();
    bindHiddenChats(ANNA.address);
    const withChats = show();
    const html = withChats.html();
    h.chat.hiddenRooms = [];
    expect(show().html()).toBe(html);
    await byId(withChats, "hidden-chats-open").trigger("click");
    await flushPromises();
    expect([pinPrompt.value !== null, hiddenFolderOpen.value]).toEqual([true, false]);
    pinPrompt.value!.answer(true);
    await flushPromises();
    expect(hiddenFolderOpen.value).toBe(true);
  });
});

describe("the settings of the folder", () => {
  const show = (): VueWrapper =>
    mount(HiddenChatsSettings, { attachTo: document.body, global: { stubs: { teleport: true, transition: false } } });
  const save = async (wrapper: VueWrapper, text: string): Promise<void> => {
    await byId(wrapper, "hidden-code").setValue(text);
    await wrapper.find("form").trigger("submit");
  };

  it("keeps a secret code, and nothing that would be found by an ordinary search", async () => {
    const wrapper = show();
    for (const text of ["green7", "*abc"]) {
      await save(wrapper, text);
      expect(wrapper.find("[role=alert]").exists(), text).toBe(true);
      expect(hiddenFolderSettings.value.code).toBeNull();
    }
    await save(wrapper, "  *green7 ");
    expect(hiddenFolderSettings.value.code).toBe("*green7");
    expect(wrapper.find("[role=alert]").exists()).toBe(false);
    expect(wrapper.find("[role=status]").text()).toBe("Now the code opens hidden chats");
    await byId(wrapper, "hidden-code").setValue("*green");
    expect(wrapper.find("[role=status]").text()).not.toContain("Now"); // not saved yet
    expect((byId(show(), "hidden-code").element as HTMLInputElement).value).toBe("*green7");
  });

  it("removes the code again", async () => {
    changeHiddenFolder({ code: "*green7" });
    const wrapper = show();
    await flushPromises(); // the window has taken the focus
    await byId(wrapper, "hidden-code-remove").trigger("click");
    expect(hiddenFolderSettings.value.code).toBeNull();
    expect((byId(wrapper, "hidden-code").element as HTMLInputElement).value).toBe("");
    expect(byId(wrapper, "hidden-code-remove").exists()).toBe(false);
    expect(document.activeElement).toBe(byId(wrapper, "hidden-code-save").element); // still in the window
  });

  it("changes what notifications say, and says that other devices know nothing", async () => {
    const wrapper = show();
    expect(hiddenFolderSettings.value.notifications).toBe("hidden");
    await wrapper.findAll("input[type=radio]").at(-1)!.setValue(true);
    expect(hiddenFolderSettings.value.notifications).toBe("none");
    expect(wrapper.text()).toMatch(/device/);
  });
});
