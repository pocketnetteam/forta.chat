// @vitest-environment happy-dom
/** The PKOIN dialog belongs to the person it was opened for. Its props follow the
 *  open chat, and a tapped notification can open another chat behind it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { computed, defineComponent, h, ref } from "vue";

const TX = "ab".repeat(32);
const { sendTransfer, sendTransferMessage, toast } = vi.hoisted(() => ({
  sendTransfer: vi.fn<(to: string, amount: number, fee: string, note?: string) => Promise<string>>(),
  sendTransferMessage: vi.fn<(txId: string, note?: string, roomId?: string) => Promise<boolean>>(),
  toast: vi.fn(),
}));
const activeRoomId = ref<string | null>("!anna");

vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => ({ get activeRoomId() { return activeRoomId.value; } }),
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ address: "PMe" }) }));
vi.mock("@/features/messaging/model/use-messages", () => ({ useMessages: () => ({ sendTransferMessage }) }));
vi.mock("../../model/use-wallet", () => ({
  useWallet: () => ({ estimateFees: vi.fn(async () => 0.001), sendTransfer }),
}));
vi.mock("../../model/wallet-store", () => ({
  useWalletStore: () => ({ balance: 1000, refresh: vi.fn() }),
  formatPkoin: (n: number) => n.toFixed(2),
}));
vi.mock("@/shared/ui/modal/Modal.vue", () => ({
  default: { name: "ModalStub", props: ["show"], emits: ["close"], template: "<div v-if='show'><slot /></div>" },
}));

import DonateModal from "../DonateModal.vue";

const PEOPLE: Record<string, { address: string; name: string }> = {
  "!anna": { address: "PAnna", name: "Anna" },
  "!boss": { address: "PBoss", name: "Boss" },
};
const people = ref(PEOPLE);
const shown = ref(false);

/** The way ChatWindow uses the dialog: always mounted, receiver of the open chat. */
const Host = defineComponent({
  setup() {
    const peer = computed(() => people.value[activeRoomId.value ?? ""] ?? { address: "", name: "" });
    return () => h(DonateModal, {
      show: shown.value,
      receiverAddress: peer.value.address,
      receiverName: peer.value.name,
      roomId: activeRoomId.value,
      onClose: () => { shown.value = false; },
    });
  },
});

const button = (w: VueWrapper, label: RegExp) => w.findAll("button").find(b => label.test(b.text()));
const sendButton = (w: VueWrapper) => button(w, /^wallet\.send(?!er)/);

async function openDialog(w: VueWrapper): Promise<void> {
  shown.value = true;
  await flushPromises();
  expect(w.find("input[type='number']").exists()).toBe(true);
}

async function prepare(w: VueWrapper, amount: string, note?: string): Promise<void> {
  await w.find("input[type='number']").setValue(amount);
  if (note) await w.find("input[type='text']").setValue(note);
  await button(w, /^wallet\.calculateFees/)!.trigger("click");
  await flushPromises();
}

/** A broadcast the test answers by hand. */
function heldBroadcast(): { done: (txId: string) => void; fail: (e: Error) => void } {
  let done!: (txId: string) => void;
  let fail!: (e: Error) => void;
  sendTransfer.mockImplementationOnce(() => new Promise<string>((resolve, reject) => { done = resolve; fail = reject; }));
  return { done: txId => done(txId), fail: e => fail(e) };
}

describe("DonateModal: receiver and chat of a transfer", () => {
  let w: VueWrapper;

  beforeEach(async () => {
    vi.clearAllMocks();
    sendTransfer.mockResolvedValue(TX);
    sendTransferMessage.mockResolvedValue(true);
    people.value = PEOPLE;
    activeRoomId.value = "!anna";
    shown.value = false;
    w = mount(Host);
    await openDialog(w);
  });

  it("pays the person it was opened for after another chat opened behind it", async () => {
    await prepare(w, "50", "for lunch");
    activeRoomId.value = "!boss";
    await flushPromises();

    expect(w.text()).toContain("Anna");
    expect(w.text()).not.toContain("Boss");
    await sendButton(w)!.trigger("click");
    await flushPromises();

    expect(sendTransfer.mock.calls).toEqual([["PAnna", 50, "exclude", "for lunch"]]);
    expect(sendTransferMessage.mock.calls).toEqual([[TX, "for lunch", "!anna"]]);
  });

  it("posts the message in the receiver's chat when another one opens during the broadcast", async () => {
    const broadcast = heldBroadcast();
    await prepare(w, "50");
    await sendButton(w)!.trigger("click");
    activeRoomId.value = "!boss";
    await flushPromises();
    broadcast.done(TX);
    await flushPromises();

    expect(sendTransferMessage.mock.calls).toEqual([[TX, undefined, "!anna"]]);
    // Nothing of it is to be seen in the chat that is open now.
    expect(toast.mock.calls).toEqual([["wallet.sent", "success", expect.any(Number)]]);
  });

  it("leaves it to the message in the open chat to say that the money is sent", async () => {
    await prepare(w, "50");
    await sendButton(w)!.trigger("click");
    await flushPromises();
    expect(sendTransferMessage).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("asks for no note and says that the money is sent when the receiver has no chat", async () => {
    activeRoomId.value = null; // the boost button of a post in a channel
    const boost = mount(DonateModal, {
      props: { show: false, receiverAddress: "PAuthor", receiverName: "Author", roomId: null },
    });
    await boost.setProps({ show: true });
    expect(boost.find("input[type='text']").exists()).toBe(false);
    await prepare(boost, "50");
    await sendButton(boost)!.trigger("click");
    await flushPromises();

    expect(sendTransferMessage).not.toHaveBeenCalled();
    expect(toast.mock.calls).toEqual([["wallet.sent", "success", expect.any(Number)]]);
    expect(boost.emitted("close")).toHaveLength(1);
  });

  it.each([
    ["is not saved", () => sendTransferMessage.mockResolvedValueOnce(false)],
    ["throws", () => sendTransferMessage.mockRejectedValueOnce(new Error("db closed"))],
  ])("does not offer the transfer again when its message %s", async (_name, breakMessage) => {
    breakMessage();
    await prepare(w, "50");
    await sendButton(w)!.trigger("click");
    await flushPromises();

    expect(shown.value).toBe(false);
    expect(toast).toHaveBeenCalledWith("wallet.sentWithoutMessage", "error", expect.any(Number));
    await openDialog(w);
    expect(button(w, /^wallet\.retry/)).toBeUndefined();
    expect(sendTransfer).toHaveBeenCalledTimes(1);
  });

  it("offers Retry when the transfer itself failed", async () => {
    sendTransfer.mockRejectedValueOnce(new Error("node refused"));
    await prepare(w, "50");
    await sendButton(w)!.trigger("click");
    await flushPromises();
    expect(sendTransferMessage).not.toHaveBeenCalled();

    await button(w, /^wallet\.retry/)!.trigger("click");
    await flushPromises();
    expect(sendTransfer).toHaveBeenCalledTimes(2);
    expect(sendTransferMessage).toHaveBeenCalledTimes(1);
  });

  it("cannot start a second transfer by closing and opening it during the broadcast", async () => {
    const broadcast = heldBroadcast();
    await prepare(w, "50", "for lunch");
    await sendButton(w)!.trigger("click");
    w.findComponent({ name: "ModalStub" }).vm.$emit("close");
    await flushPromises();
    expect(shown.value).toBe(false);

    activeRoomId.value = "!boss";
    await openDialog(w);
    expect(w.text()).toContain("Anna");
    expect(sendButton(w)!.attributes("disabled")).toBeDefined();
    broadcast.done(TX);
    await flushPromises();

    expect(shown.value).toBe(false);
    expect(sendTransfer).toHaveBeenCalledTimes(1);
    expect(sendTransferMessage.mock.calls).toEqual([[TX, "for lunch", "!anna"]]);
    await openDialog(w);
    expect(w.text()).toContain("Boss");
  });

  it("reports a transfer that failed after the dialog was closed", async () => {
    const broadcast = heldBroadcast();
    await prepare(w, "50");
    await sendButton(w)!.trigger("click");
    shown.value = false;
    await flushPromises();
    broadcast.fail(new Error("node refused"));
    await flushPromises();

    expect(toast).toHaveBeenCalledWith("node refused", "error", expect.any(Number));
  });

  it("opens empty for the next person after the Android back button", async () => {
    await prepare(w, "50", "for lunch");
    shown.value = false; // ChatWindow's back handler only hides the dialog
    activeRoomId.value = "!boss";
    await flushPromises();
    await openDialog(w);

    expect(w.text()).toContain("Boss");
    expect((w.find("input[type='number']").element as HTMLInputElement).value).toBe("");
    expect((w.find("input[type='text']").element as HTMLInputElement).value).toBe("");
  });

  it("takes the address when the members of this chat load after it opened", async () => {
    shown.value = false;
    people.value = {};
    await flushPromises();
    await openDialog(w);
    people.value = PEOPLE;
    await flushPromises();

    expect(w.text()).toContain("Anna");
    await prepare(w, "5");
    await sendButton(w)!.trigger("click");
    await flushPromises();
    expect(sendTransfer.mock.calls[0][0]).toBe("PAnna");
  });
});
