import { createTestingPinia } from "@pinia/testing";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { setActivePinia } from "pinia";
import { defineComponent, h, nextTick, ref, watch } from "vue";
import { vi } from "vitest";
import { useChatStore } from "@/entities/chat";
import { makeRoom } from "@/test-utils";
import ForwardPicker from "../ForwardPicker.vue";
import MessageInput from "../MessageInput.vue";

/** ChatWindow.vue reduced to what matters here: the composer exists only while a
 *  chat is open and nothing is being selected, the picker opens on request. */
const ChatWindowStub = defineComponent({
  setup() {
    const store = useChatStore();
    const isPickerOpen = ref(false);
    watch(() => store.forwardPickerRequested, (isRequested) => {
      if (!isRequested) return;
      isPickerOpen.value = true;
      store.forwardPickerRequested = false;
    });
    return () => [
      store.activeRoomId && !store.selectionMode ? h(MessageInput, { key: "composer" }) : null,
      h(ForwardPicker, { key: "picker", show: isPickerOpen.value, onClose: () => { isPickerOpen.value = false; } }),
    ];
  },
});

/** Renders every row: the real one needs a layout. */
const PlainScroller = defineComponent({
  name: "RecycleScroller",
  props: { items: { type: Array, required: true } },
  setup: (props, { slots }) => () => h("div", { class: "rows" }, props.items.map((item) => slots.default?.({ item }))),
});

const STUBS = {
  teleport: true,
  RecycleScroller: PlainScroller,
  Avatar: true, UserAvatar: true,
  AttachmentPanel: true, EmojiPicker: true, MediaPreview: true, PollCreator: true,
  SendErrorBanner: true, OutboxStuckBanner: true, MentionAutocomplete: true,
};

export async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

export interface ComposerHarness {
  store: ReturnType<typeof useChatStore>;
  wrapper: VueWrapper;
  /** Opens a chat. Null goes back to the chat list (Android Back). */
  open(roomId: string | null): Promise<void>;
  /** Taps a chat in the forward picker. */
  pick(roomName: string): Promise<void>;
  type(text: string): Promise<void>;
  /** Taps the button with this label. */
  tap(label: string): Promise<void>;
  /** Does nothing while the button is disabled, like a finger. */
  tapSend(): Promise<void>;
  /** Enter in the text field: sends on a desktop. */
  pressEnter(): Promise<void>;
  /** What stands in the text field. */
  field(): string;
  /** First line of each bar that is open above the text field. */
  bars(): string[];
  /** Taps the X of the forward bar and confirms. */
  cancelForward(): Promise<void>;
}

/** The real composer and the real forward picker on the real chat store. The
 *  test file mocks what lies below them. `rooms`: id -> name. */
export function mountComposer(rooms: Record<string, string>): ComposerHarness {
  setActivePinia(createTestingPinia({ stubActions: false }));
  const store = useChatStore();
  store.rooms = Object.entries(rooms).map(([id, name]) => makeRoom({ id, name, members: [] }));
  const wrapper = mount(ChatWindowStub, { global: { stubs: STUBS } });

  const textarea = () => wrapper.get<HTMLTextAreaElement>('[data-testid="message-input"]');
  const openBars = () => wrapper.findAll(".input-bar-grid--open");
  const tap = async (label: string) => {
    const button = wrapper.findAll("button").find((b) => b.text().includes(label));
    if (!button) throw new Error(`no button "${label}"`);
    await button.trigger("click");
    await settle();
  };

  return {
    store,
    wrapper,
    async open(roomId) {
      store.setActiveRoom(roomId);
      await settle();
    },
    async pick(roomName) {
      await vi.waitFor(() => { if (!wrapper.find(".rows button").exists()) throw new Error("the picker is empty"); });
      const row = wrapper.findAll(".rows button").find((b) => b.text().includes(roomName));
      if (!row) throw new Error(`no chat "${roomName}" in the picker`);
      await row.trigger("click");
      await settle();
    },
    async type(text) {
      await textarea().setValue(text);
      await settle();
    },
    tap,
    async tapSend() {
      const button = wrapper.find('[data-testid="send-button"]');
      if (button.exists()) await button.trigger("click");
      await settle();
    },
    async pressEnter() {
      await textarea().trigger("keydown", { key: "Enter" });
      await settle();
    },
    field: () => textarea().element.value,
    bars: () => openBars().map((bar) => bar.get(".font-medium").text()),
    async cancelForward() {
      const cross = openBars().at(-1)?.findAll("button").at(-1);
      if (!cross) throw new Error("no forward bar");
      await cross.trigger("click");
      await tap("forward.cancelConfirm.cancel");
    },
  };
}

/** Holds the record button and slides up: the recording goes on hands-free. */
export async function recordHandsFree(chat: ComposerHarness, isMicrophoneOn: () => boolean): Promise<void> {
  await chat.wrapper.get(".rec-btn").trigger("mousedown", { clientY: 500 });
  await vi.waitFor(() => { if (!isMicrophoneOn()) throw new Error("not recording yet"); });
  await settle();
  document.dispatchEvent(new MouseEvent("mousemove", { clientY: 300 }));
  document.dispatchEvent(new MouseEvent("mouseup"));
  await settle();
}
