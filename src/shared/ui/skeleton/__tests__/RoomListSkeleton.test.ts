// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";

// useI18n is auto-imported from @/shared/lib/i18n — mock the module so t()
// echoes the key, letting us assert which translation key the skeleton chose
// (the real useI18n needs an active Pinia locale store).
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (k: string) => k, locale: { value: "en" } }),
}));
const isOnline = vi.hoisted(() => ({ value: true }));
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline }) }));

import RoomListSkeleton from "../RoomListSkeleton.vue";

describe("RoomListSkeleton", () => {
  it("shows the normal loading text on first load", () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true } });
    expect(wrapper.text()).toContain("contactList.loadingChats");
    expect(wrapper.text()).toContain("contactList.loadingChatsHint");
    expect(wrapper.text()).not.toContain("contactList.loadingChatsSlow");
  });

  it("shows the slow loading text when slow=true", () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true, slow: true } });
    expect(wrapper.text()).toContain("contactList.loadingChatsSlow");
    expect(wrapper.text()).toContain("contactList.loadingChatsSlowHint");
  });

  it("renders only the loading header when rows=0", () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true, rows: 0 } });
    expect(wrapper.text()).toContain("contactList.loadingChats");
    expect(wrapper.findAll(".animate-pulse")).toHaveLength(0);
    expect(wrapper.classes()).not.toContain("h-full");
  });

  it("renders 6 skeleton rows by default", () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true } });
    expect(wrapper.findAll(".space-y-1 > div")).toHaveLength(6);
  });

  it("does not render the loading message block when firstLoad is false", () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: false } });
    expect(wrapper.text()).not.toContain("contactList.loadingChats");
    expect(wrapper.text()).not.toContain("contactList.loadingChatsSlow");
  });

  it.each([
    ["waiting", "contactList.firstSyncWaiting", undefined],
    ["downloading", "contactList.firstSyncDownloading", false],
    ["downloading", "contactList.firstSyncSlow", true],
    ["preparing", "contactList.firstSyncPreparing", undefined],
  ] as const)("names the %s step of the first sync instead of the general hint: %s", (phase, key, slow) => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true, progress: { phase, bytes: 2_500_000, slow } } });
    expect(wrapper.text()).toContain(key);
    expect(wrapper.text()).not.toContain("contactList.loadingChatsHint");
  });

  it("says above the newest chats that only the others are missing", () => {
    const wrapper = mount(RoomListSkeleton, {
      props: { firstLoad: true, partial: true, rows: 0, slow: true, progress: { phase: "waiting", bytes: 0 } },
    });
    expect(wrapper.text()).toContain("contactList.loadingOtherChats");
    expect(wrapper.text()).toContain("contactList.firstSyncWaiting");
    expect(wrapper.text()).not.toContain("contactList.loadingChats");
  });

  it("says that the connection is missing, except for the step that needs none", () => {
    isOnline.value = false;
    try {
      const text = (phase: "waiting" | "downloading" | "preparing" | null) => mount(RoomListSkeleton, {
        props: { firstLoad: true, progress: phase && { phase, bytes: 1 } },
      }).text();
      for (const phase of [null, "waiting", "downloading"] as const) {
        expect(text(phase)).toContain("contactList.firstSyncOffline");
      }
      expect(text("preparing")).toContain("contactList.firstSyncPreparing");
    } finally {
      isOnline.value = true;
    }
  });

  it("asks the user when the device did not get through the first sync", async () => {
    const wrapper = mount(RoomListSkeleton, { props: { firstLoad: true, progress: { phase: "failed", bytes: 1 } } });
    expect(wrapper.get("[role=alert]").text()).toContain("contactList.firstSyncFailed");
    expect(wrapper.text()).not.toContain("contactList.loadingChats");
    expect(wrapper.findAll(".animate-spin, .animate-pulse")).toHaveLength(0);
    await wrapper.get("button").trigger("click");
    expect(wrapper.emitted("retry")).toHaveLength(1);
  });
});
