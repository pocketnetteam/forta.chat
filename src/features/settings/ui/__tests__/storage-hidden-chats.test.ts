// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const entry = (roomId: string, category: string, size: number) =>
  ({ mxc: `mxc://${roomId}/${category}`, roomId, category, size, mime: "text/plain", fileName: `${roomId}-${category}.txt` });
const ROOMS = ["!plain:s", "!hidden:s"];
const list = (category: string) => ROOMS.map((roomId, i) => entry(roomId, category, i ? 4096 : 1024));
vi.mock("@/shared/lib/media-cache", async (original) => ({
  ...(await original<object>()),
  getMediaCache: () => ({
    snapshot: async () => ({
      breakdown: { image: 0, video: 0, audio: 0, other: 0, total: 15_360 },
      byRoom: ROOMS.map((roomId) => ({ roomId, count: 3, totalBytes: 3072 })),
      byCategory: { media: list("media"), file: list("file"), voice: list("voice") },
    }),
  }),
}));
vi.mock("../../model/use-media-thumbnails", () => ({ useMediaThumbnails: () => ({ thumbnails: {} }) }));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => ({ rooms: ROOMS.map((id) => ({ id, name: `Chat ${id}`, isGroup: true })) }),
}));

import { bindHiddenChats, hideChats, setHiddenFolderOpen } from "@/shared/lib/hidden-chats";
import { ANNA, seedAccounts } from "@/test-utils/locked-app";
import StorageSettings from "../StorageSettings.vue";

enableAutoUnmount(afterEach);
beforeEach(() => {
  setActivePinia(createPinia());
  seedAccounts();
  bindHiddenChats(ANNA.address);
  hideChats(["!hidden:s"]);
});
afterEach(() => {
  setHiddenFolderOpen(false);
  bindHiddenChats(null);
});

it("names no hidden chat, shows none of its files and leaves it out of the sums", async () => {
  setHiddenFolderOpen(true); // opening the folder does not bring them here either
  const page = mount(StorageSettings, { global: { stubs: { Avatar: true, StoragePreview: true, teleport: true } } });
  await flushPromises();
  expect(page.text()).toContain("3.0 KB"); // 3 x 1 KB, not 15
  for (const tab of page.findAll("button.shrink-0")) {
    await tab.trigger("click");
    expect(page.findAll("li").length, tab.text()).toBe(1);
    expect(page.text(), tab.text()).toContain("Chat !plain:s");
    expect(page.html(), tab.text()).not.toContain("!hidden:s");
  }
});
