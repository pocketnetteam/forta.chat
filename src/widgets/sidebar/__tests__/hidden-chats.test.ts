// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";

type Room = { id: string; unreadCount: number };
const h = vi.hoisted(() => ({
  chat: null as unknown as Record<string, unknown> & { hiddenRooms: Room[] },
  back: new Map<string, () => boolean>(),
  toast: vi.fn(),
  hasCrypto: true,
}));
/** Something that can be found and has the attributes it was given. */
const stub = vi.hoisted(() => async (name: string) => {
  const { defineComponent, h: node } = await import("vue");
  return defineComponent({ name, setup: (_, { slots }) => () => node("div", { class: name }, slots.all?.()) });
});
vi.mock("@/entities/chat", () => ({ useChatStore: () => h.chat, resolveCachedRoomsAddress: () => null }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: null, matrixReady: false }) }));
vi.mock("@/entities/channel", () => ({
  useChannelStore: () => ({ channels: [], hydrateFromDexie: async () => undefined, fetchChannels: () => undefined }),
}));
vi.mock("@/entities/ai-chat", () => ({ useAiChatStore: () => ({}) }));
vi.mock("@/entities/local-ai", () => ({ useLocalAiStore: () => ({}) }));
vi.mock("@/features/wallet", () => ({ useWalletStore: () => ({ isAvailable: false, status: "idle", balance: null }) }));
vi.mock("@/features/channels", async () => ({ ChannelList: await stub("ChannelList") }));
vi.mock("@/features/ai-chat", async () => ({ AiChatList: await stub("AiChatList") }));
vi.mock("@/features/invite", async () => ({ InviteModal: await stub("InviteModal") }));
vi.mock("@/features/sync-status", async () => ({ ConnectionStatusHeader: await stub("ConnectionStatusHeader") }));
vi.mock("@/features/contacts", async () => ({
  ContactList: await stub("ContactList"),
  ContactSearch: await stub("ContactSearch"),
  FolderTabs: await stub("FolderTabs"),
}));
vi.mock("@/features/contacts/ui/SwipeableTabs.vue", async () => ({ default: await stub("SwipeableTabs") }));
vi.mock("@/features/app-lock", async () => ({ PinDialog: await stub("PinDialog") }));
vi.mock("../ui/ContactsPanel.vue", async () => ({ default: await stub("ContactsPanel") }));
vi.mock("../ui/SettingsPanel.vue", async () => ({ default: await stub("SettingsPanel") }));
vi.mock("../ui/TorShieldIndicator.vue", async () => ({ default: await stub("TorShieldIndicator") }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/shared/lib/composables/use-android-back-handler", () => ({
  useAndroidBackHandler: (id: string, _priority: number, handler: () => boolean) => h.back.set(id, handler),
}));
vi.mock("@/shared/lib/vault/crypto", async (original) => ({
  ...(await original<typeof import("@/shared/lib/vault/crypto")>()),
  isCryptoAvailable: () => h.hasCrypto,
}));

import { pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import {
  bindHiddenChats,
  changeHiddenFolder,
  hiddenFolderOpen,
  hideChats,
  isHiddenChat,
  setHiddenFolderOpen,
} from "@/shared/lib/hidden-chats";
import { chatsToHide } from "@/features/hidden-chats";
import { useSelectionStore } from "@/features/selection";
import { ANNA, seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import ChatSidebar from "../ChatSidebar.vue";
import { useSidebarTab } from "../model/use-sidebar-tab";

enableAutoUnmount(afterEach);
let sidebar: VueWrapper;
const byId = (id: string) => sidebar.find(`[data-testid="${id}"]`);
const find = (name: string) => sidebar.findComponent({ name });
const search = () => sidebar.find("input[autocomplete=off]");
const type = async (text: string): Promise<void> => {
  await search().setValue(text);
  await flushPromises();
};
const show = async (): Promise<void> => {
  sidebar = mount(ChatSidebar, { attachTo: document.body, global: { stubs: { teleport: true } } });
  await flushPromises();
};
const select = (...ids: string[]): void => ids.forEach((id) => useSelectionStore().activate(id));

beforeEach(() => {
  setActivePinia(createPinia());
  seedAccounts();
  bindHiddenChats(ANNA.address);
  h.back.clear();
  h.toast.mockClear();
  h.hasCrypto = true;
  h.chat = reactive({
    hiddenRooms: [] as Room[],
    mutedRoomIds: new Set<string>(),
    inviteCount: 0,
    isRoomListLoading: false,
    loadCachedRooms: () => undefined,
    markRoomAsRead: vi.fn(),
  });
  useSidebarTab().setTab("chats");
});
afterEach(() => {
  pinPrompt.value?.answer(false);
  chatsToHide.value = null;
  setHiddenFolderOpen(false);
  bindHiddenChats(null);
});

describe("the folder in place of the list", () => {
  beforeEach(show);

  it("covers the list, which no reader and no key finds meanwhile", async () => {
    expect(byId("hidden-chats").exists()).toBe(false);
    setHiddenFolderOpen(true);
    await flushPromises();
    expect(byId("hidden-chats").attributes("aria-label")).toBeTruthy();
    expect(find("SwipeableTabs").element.closest(".invisible")).not.toBeNull();
    const [folder] = sidebar.findAllComponents({ name: "ContactList" }).filter((list) => list.attributes("filter") === "hidden");
    expect(folder.element.closest(".invisible")).toBeNull();
    expect(sidebar.find(".invite-fab").exists()).toBe(false);
    expect(document.activeElement).toBe(byId("hidden-chats-back").element);
  });

  it("closes with its arrow and with the Back button", async () => {
    setHiddenFolderOpen(true);
    await flushPromises();
    await byId("hidden-chats-back").trigger("click");
    expect([hiddenFolderOpen.value, byId("hidden-chats").exists()]).toEqual([false, false]);
    setHiddenFolderOpen(true);
    await flushPromises();
    expect([h.back.get("hidden-chats")!(), hiddenFolderOpen.value]).toEqual([true, false]);
  });

  it("closes with every way to another tab, and is brought back by none", async () => {
    setHiddenFolderOpen(true);
    await flushPromises();
    useSidebarTab().setTab("contacts");
    await flushPromises();
    expect(hiddenFolderOpen.value).toBe(false);
    useSidebarTab().setTab("chats");
    await flushPromises();
    expect(byId("hidden-chats").exists()).toBe(false);
  });

  it("comes up from the settings, where it can be opened as well", async () => {
    useSidebarTab().setTab("settings");
    await flushPromises();
    setHiddenFolderOpen(true);
    await flushPromises();
    expect([useSidebarTab().activeTab.value, byId("hidden-chats").exists()]).toEqual(["chats", true]);
  });
});

describe("the secret code in the search", () => {
  it("opens the folder after the PIN and does not stay in the field", async () => {
    await seedWithPin();
    bindHiddenChats(ANNA.address);
    changeHiddenFolder({ code: "*green7" });
    await show();
    await type("*green");
    expect([hiddenFolderOpen.value, pinPrompt.value]).toEqual([false, null]);
    await type("*green7");
    expect((search().element as HTMLInputElement).value).toBe("");
    expect([hiddenFolderOpen.value, pinPrompt.value !== null]).toEqual([false, true]);
    pinPrompt.value!.answer(true);
    await flushPromises();
    expect(byId("hidden-chats").exists()).toBe(true);
  });
});

describe("hiding the selected chats", () => {
  beforeEach(show);

  it("asks first without a PIN, says what it is worth, and does it after the answer", async () => {
    select("!a:s", "!b:s");
    await flushPromises();
    await byId("selection-hide").trigger("click");
    expect(useSelectionStore().isSelectionMode).toBe(false);
    expect([byId("hide-without-pin").exists(), isHiddenChat("!a:s")]).toEqual([true, false]);
    await byId("hide-anyway").trigger("click");
    expect([isHiddenChat("!a:s"), isHiddenChat("!b:s"), byId("hide-without-pin").exists()]).toEqual([true, true, false]);
  });

  it("hides nothing when the question is closed", async () => {
    select("!a:s");
    await flushPromises();
    await byId("selection-hide").trigger("click");
    await sidebar.findAll("[data-testid=hide-without-pin] button").at(-1)!.trigger("click");
    expect([isHiddenChat("!a:s"), byId("hide-without-pin").exists(), h.toast.mock.calls.length]).toEqual([false, false, 0]);
  });

  it("offers to set a PIN first, and hides when that is done, not when it was given up", async () => {
    for (const [outcome, isDone] of [["close", false], ["done", true]] as const) {
      select("!a:s");
      await flushPromises();
      await byId("selection-hide").trigger("click");
      await byId("hide-set-pin").trigger("click");
      await vi.waitFor(() => expect(find("PinDialog").exists()).toBe(true));
      expect(find("PinDialog").attributes("task")).toBe("set");
      const { onDone, onClose } = find("PinDialog").vm.$attrs as Record<string, () => void>;
      (outcome === "done" ? onDone : onClose)();
      await flushPromises();
      expect([isHiddenChat("!a:s"), find("PinDialog").exists()], outcome).toEqual([isDone, false]);
    }
  });

  it("does not offer a PIN where the page cannot encrypt", async () => {
    h.hasCrypto = false;
    select("!a:s");
    await flushPromises();
    await byId("selection-hide").trigger("click");
    expect([byId("hide-set-pin").exists(), byId("hide-anyway").exists()]).toEqual([false, true]);
  });

  it("brings hidden ones back from the folder", async () => {
    hideChats(["!a:s", "!b:s"]);
    setHiddenFolderOpen(true);
    await flushPromises();
    select("!a:s");
    await flushPromises();
    await sidebar.find("[data-testid=hidden-chats] [data-testid=selection-hide]").trigger("click");
    expect([isHiddenChat("!a:s"), isHiddenChat("!b:s"), hiddenFolderOpen.value]).toEqual([false, true, true]);
  });

  it("carries no selection into the folder or out of it", async () => {
    const selection = useSelectionStore();
    select("!plain:s");
    setHiddenFolderOpen(true);
    await flushPromises();
    expect(selection.isSelectionMode).toBe(false);
    select("!a:s");
    setHiddenFolderOpen(false);
    await flushPromises();
    expect(selection.isSelectionMode).toBe(false);
  });
});

describe("without a PIN", () => {
  beforeEach(show);

  it("the folder says that it is not protected and offers a PIN", async () => {
    setHiddenFolderOpen(true);
    await flushPromises();
    expect(byId("hidden-chats-unprotected").exists()).toBe(true);
    await byId("hidden-chats-set-pin").trigger("click");
    await vi.waitFor(() => expect(find("PinDialog").exists()).toBe(true));
  });

  it("with one it does not", async () => {
    await seedWithPin();
    bindHiddenChats(ANNA.address);
    setHiddenFolderOpen(true);
    await flushPromises();
    expect(byId("hidden-chats-unprotected").exists()).toBe(false);
  });

  it("the settings of the folder open over it", async () => {
    setHiddenFolderOpen(true);
    await flushPromises();
    await byId("hidden-chats-gear").trigger("click");
    expect(byId("hidden-chats-settings").exists()).toBe(true);
  });
});
