// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

const peekRoom = vi.fn(async (_roomId: string): Promise<object | null> => ({ name: "Chess club", memberCount: 7 }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => ({ peekRoom }) }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
let back: () => boolean;
vi.mock("@/shared/lib/composables/use-android-back-handler", () => ({
  useAndroidBackHandler: (_id: string, _priority: number, handler: () => boolean) => { back = handler; },
}));

const { default: JoinRoomPreviewModal } = await import("./JoinRoomPreviewModal.vue");

const ROOM = "!chess:test";
const open = async (show = true) => {
  const modal = mount(JoinRoomPreviewModal, {
    props: { show, roomId: show ? ROOM : "" },
    global: { stubs: { teleport: true, Avatar: true } },
    attachTo: document.body,
  });
  await flushPromises();
  return modal;
};

enableAutoUnmount(afterEach);
beforeEach(() => { vi.clearAllMocks(); });

it("asks before anybody joins", async () => {
  const modal = await open();
  const dialog = modal.get('[role="dialog"]');
  expect(dialog.attributes()).toMatchObject({ "aria-modal": "true", "aria-label": "Chess club" });
  expect(document.activeElement).toBe(dialog.element);
  expect(modal.emitted("join")).toBeUndefined();
  await modal.findAll("button").find((b) => b.text() === "joinRoom.join")!.trigger("click");
  expect(modal.emitted("join")).toHaveLength(1);
});

it("closes with the Back button of the phone and with Escape", async () => {
  const modal = await open();
  expect(back()).toBe(true);
  await modal.get('[role="dialog"]').trigger("keydown", { key: "Escape" });
  expect(modal.emitted("cancel")).toHaveLength(2);
  expect(modal.emitted("join")).toBeUndefined();
});

it("leaves the Back button to others while it is closed", async () => {
  const modal = await open(false);
  expect(back()).toBe(false);
  expect(modal.emitted("cancel")).toBeUndefined();
  expect(peekRoom).not.toHaveBeenCalled();
});
