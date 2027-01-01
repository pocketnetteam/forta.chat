// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const PEER = "PTargetAddr12345678901234567890AB";
const h = vi.hoisted(() => ({ hidden: [] as object[], listed: [] as object[], open: vi.fn(), call: vi.fn() }));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => ({ sortedRooms: h.listed, hiddenRooms: h.hidden, setActiveRoom: h.open, getLocalAlias: () => undefined }),
}));
vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({ loadUsersInfo: async () => undefined, getBastyonUserData: () => ({ name: "Anna" }) }),
}));
vi.mock("@/entities/user", () => ({ UserAvatar: { template: "<i />" } }));
vi.mock("@/features/video-calls", () => ({
  useCallLauncher: () => ({
    launch: h.call,
    pickerOpen: { value: false },
    pickerOptions: { value: [] },
    pickerAnchor: { value: { x: 0, y: 0 } },
  }),
  CallProviderPicker: { template: "<i />" },
}));

import { hexEncode } from "@/shared/lib/matrix/functions";
import UserProfilePanel from "../UserProfilePanel.vue";

const direct = { id: "!direct:s", isGroup: false, members: [hexEncode(PEER).toLowerCase()] };
enableAutoUnmount(afterEach);
beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

// The chat store asks for the PIN then; a profile that did nothing would tell that the chat is hidden.
it("finds the chat with a person also when it is hidden", async () => {
  for (const [listed, hidden] of [[[direct], []], [[], [direct]]]) {
    Object.assign(h, { listed, hidden });
    const panel = mount(UserProfilePanel, { props: { show: true, address: PEER }, global: { stubs: { teleport: true } } });
    await flushPromises();
    await panel.findAll("button").find((button) => button.text() === "Chat")!.trigger("click");
    expect(h.open).toHaveBeenLastCalledWith("!direct:s");
    panel.unmount();
  }
  expect(h.open).toHaveBeenCalledTimes(2);
});
