// @vitest-environment happy-dom
/** The PKOIN dialog on top of the real wallet and a simulated network: whatever
 *  a person taps after a payment without an answer, the receiver is paid once. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { MIN_FEE, SimulatedNetwork } from "../../__tests__/simulated-network";

const ME = "PMe";
const address = ref<string | null>(ME);
const activeRoomId = ref<string | null>("!anna");
const { queueTransferMessage, toast } = vi.hoisted(() => ({
  queueTransferMessage: vi.fn(async (_message: { clientId: string }) => true),
  toast: vi.fn(),
}));

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({
    get address() { return address.value; },
    get isAuthenticated() { return address.value !== null; },
  }),
}));
vi.mock("@/entities/chat", () => ({
  useChatStore: () => ({ get activeRoomId() { return activeRoomId.value; } }),
}));
vi.mock("@/shared/api/sdk-bridge", () => ({ getPocketnetInstance: () => ({ user: { keys: () => ({}) } }) }));
vi.mock("@/features/messaging/model/transfer-message", () => ({ queueTransferMessage }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/ui/modal/Modal.vue", () => ({
  default: { name: "ModalStub", props: ["show"], emits: ["close"], template: "<div v-if='show'><slot /></div>" },
}));

import { deletePayment, loadPayments } from "../../lib/payment-db";
import { usePaymentsStore } from "../../model/payments-store";
import DonateModal from "../DonateModal.vue";

const HOUR = 60 * 60_000;
const UNANSWERED = "50 PKOIN to Anna: the network has not answered yet. The payment may already have gone through.";
let net: SimulatedNetwork;

enableAutoUnmount(afterEach);

/** Database and network answer in many small steps. */
const settle = async () => {
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    await flushPromises();
  }
};
const buttons = (w: VueWrapper) => w.findAll("button").map((b) => b.text());
const tap = async (w: VueWrapper, label: RegExp) => {
  const button = w.findAll("button").find((b) => label.test(b.text()));
  if (!button) throw new Error(`no button ${label}, only: ${buttons(w).join(" | ")}`);
  await button.trigger("click");
  await settle();
};
const isForm = (w: VueWrapper) => w.find("input[type='number']").exists();
const isOpen = (w: VueWrapper) => (w.props() as { show: boolean }).show;

async function open(name = "Anna", roomId: string | null = `!${name.toLowerCase()}`): Promise<VueWrapper> {
  const w = mount(DonateModal, {
    props: { show: false, receiverAddress: `P${name}`, receiverName: name, roomId, onClose: () => w.setProps({ show: false }) },
  });
  await w.setProps({ show: true });
  await settle();
  return w;
}
async function fillAndSend(w: VueWrapper, amount: number): Promise<void> {
  await w.find("input[type='number']").setValue(String(amount));
  await tap(w, /^Calculate fees/);
  await tap(w, /^Send \d/);
}
/** Anna's dialog after a payment of 50 without an answer; the network is back. */
async function openUnanswered(line: "mute" | "down"): Promise<VueWrapper> {
  const w = await open();
  net.setLines(line);
  await fillAndSend(w, 50);
  net.setLines("ok");
  return w;
}
const restart = () => setActivePinia(createPinia());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  activeRoomId.value = "!anna";
  for (const { id } of await loadPayments()) await deletePayment(id);
  net = new SimulatedNetwork();
  net.fund(ME, 100, 80, 60);
  net.install();
  restart();
});

describe("DonateModal after a payment without an answer", () => {
  it.each(["mute", "down"] as const)("offers nothing but this payment (line: %s)", async (line) => {
    const w = await openUnanswered(line);
    expect(w.text()).toContain(UNANSWERED);
    expect(isForm(w)).toBe(false);
    expect(buttons(w)).toEqual(["Check", "Send the same payment again"]);

    await tap(w, /^Send the same/);
    expect(isOpen(w)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith("50 PKOIN sent to Anna", "success", expect.any(Number));
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
    expect(queueTransferMessage).toHaveBeenCalledTimes(1);
  });

  it("says what a check has shown", async () => {
    const w = await openUnanswered("down");
    await tap(w, /^Check/);
    expect(w.text()).toContain("The network does not know this payment so far.");
    net.setLines("down");
    await tap(w, /^Check/);
    expect(w.text()).toContain("No answer again.");
    expect(buttons(w)).toEqual(["Check", "Send the same payment again"]);
  });

  it("shows the same payment when it is opened again, elsewhere and after a restart", async () => {
    const w = await openUnanswered("down");
    await w.setProps({ show: false });
    await w.setProps({ show: true });
    await settle();
    expect(w.text()).toContain(UNANSWERED);

    const onPost = await open("Anna", null); // the boost button of a post by Anna
    expect(onPost.text()).toContain(UNANSWERED);
    restart();
    const afterRestart = await open();
    expect(afterRestart.text()).toContain(UNANSWERED);
    expect([w, onPost, afterRestart].some(isForm)).toBe(false);
  });

  it("closes by itself when the payment is found in the background", async () => {
    const w = await openUnanswered("down");
    const [{ hex }] = net.broadcasts;
    net.bring(hex);
    await usePaymentsStore().checkAll();
    await settle();

    expect(isOpen(w)).toBe(false);
    expect(toast).toHaveBeenCalledWith("50 PKOIN sent to Anna", "success", expect.any(Number));
  });

  it("warns about it in the dialog of somebody else, and pays them with other coins", async () => {
    await openUnanswered("down");
    activeRoomId.value = "!boss";
    const boss = await open("Boss");
    expect(boss.text()).toContain(UNANSWERED);
    expect(boss.text()).toContain("Its coins are set aside. What you send now is a separate payment.");
    expect(isForm(boss)).toBe(true);
    expect(buttons(boss)).toContain("Check");
    expect(buttons(boss)).not.toContain("Send the same payment again");

    await fillAndSend(boss, 30);
    net.mine();
    expect([net.paidTo("PAnna"), net.paidTo("PBoss")]).toEqual([[], [30]]);
    const anna = await open();
    await tap(anna, /^Send the same/);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("says nothing about it in another account of this device, which may be all its PIN opens", async () => {
    await openUnanswered("down");
    address.value = "PWork";
    net.fund("PWork", 100);
    restart();
    await usePaymentsStore().checkAll();
    try {
      for (const receiver of ["Anna", "Boris"]) {
        const w = await open(receiver);
        expect([isForm(w), w.text().includes("not answered"), w.text().includes("50 PKOIN")]).toEqual([true, false, false]);
      }
      expect(toast).not.toHaveBeenCalled();
    } finally {
      address.value = ME;
    }
  });

  it("gives the form back when the payment turns out to be impossible", async () => {
    const w = await openUnanswered("down");
    net.spendElsewhere(usePaymentsStore().unanswered[0].inputs);
    await tap(w, /^Send the same/);
    expect(w.text()).toContain("Another operation is using the same coins.");
    net.mine();
    await tap(w, /^Send the same/);
    expect(w.text()).toContain("The payment did not go through: its coins were used by another operation. You can pay again.");
    expect(isForm(w)).toBe(true);
    expect(buttons(w)).not.toContain("Retry"); // the form is the way to pay again

    await fillAndSend(w, 40);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([40]);
  });

  it("explains a second payment once the first one is known not to have arrived", async () => {
    await (await openUnanswered("down")).setProps({ show: false });
    vi.setSystemTime(Date.now() + HOUR + 1000);
    await usePaymentsStore().checkAll();
    await usePaymentsStore().checkAll();
    const w = await open();
    expect(w.text()).toContain("An earlier payment of 50 PKOIN to this person has not arrived. If you pay again, only one of the two can go through.");
    await fillAndSend(w, 45);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([45]);
  });

  it("names the earlier amount when that payment turns out to be the one that went through", async () => {
    const w = await openUnanswered("down");
    const [{ hex }] = net.broadcasts;
    vi.setSystemTime(Date.now() + HOUR + 1000);
    await usePaymentsStore().checkAll(); // the one that runs already
    await usePaymentsStore().checkAll();
    await settle();
    expect(isForm(w)).toBe(true);
    net.bring(hex);
    net.mine();

    await fillAndSend(w, 7);
    expect(isOpen(w)).toBe(false);
    expect(toast).toHaveBeenLastCalledWith("50 PKOIN sent to Anna", "success", expect.any(Number));
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });

  it("tells it when the dialog was closed meanwhile", async () => {
    const w = await open();
    await w.find("input[type='number']").setValue("50");
    await tap(w, /^Calculate fees/);
    net.setLines("down");
    void w.findAll("button").find((b) => /^Send \d/.test(b.text()))!.trigger("click");
    await w.setProps({ show: false });
    await settle();
    expect(toast).toHaveBeenCalledWith(UNANSWERED, "error", expect.any(Number));
  });
});

describe("DonateModal: other outcomes", () => {
  it("offers Retry after a definite refusal, and that pays once", async () => {
    const w = await open();
    net.nodes[0].refusal = MIN_FEE;
    await fillAndSend(w, 50);
    expect(w.text()).toContain(`The network did not accept the payment: ${MIN_FEE.message}`);
    net.nodes[0].refusal = null;
    await tap(w, /^Retry/);
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
    expect(isOpen(w)).toBe(false);
  });

  it("pays once when the button is tapped in two dialogs at the same time", async () => {
    const [one, two] = [await open(), await open()];
    for (const w of [one, two]) {
      await w.find("input[type='number']").setValue("50");
      await tap(w, /^Calculate fees/);
    }
    for (const w of [one, two]) void w.findAll("button").find((b) => /^Send \d/.test(b.text()))!.trigger("click");
    await settle();
    net.mine();
    expect(net.paidTo("PAnna")).toEqual([50]);
  });
});
