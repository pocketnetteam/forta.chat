// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive, nextTick } from "vue";
import { parseInviteUrl } from "@/shared/lib/parse-invite-url";

const auth = reactive({ address: "PABCdefGHIjklMNOpqrSTUvwx12", privateKey: "secret" });
const { toDataURL, copy, toast } = vi.hoisted(() => ({
  toDataURL: vi.fn(async () => "data:image/png;base64,QR"),
  copy: vi.fn(async () => {}),
  toast: vi.fn(),
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
vi.mock("qrcode", () => ({ toDataURL }));
vi.mock("@/shared/lib/share-link", () => ({ copyToClipboard: copy }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import ShareProfileQrButton from "./ShareProfileQrButton.vue";
import ProfileQrModal from "./ProfileQrModal.vue";

enableAutoUnmount(afterEach);
beforeEach(() => {
  auth.address = "PABCdefGHIjklMNOpqrSTUvwx12";
  vi.clearAllMocks();
});

describe("public profile QR", () => {
  it("encodes the same public invite URL that can be copied", async () => {
    const wrapper = mount(ProfileQrModal, {
      props: { address: auth.address },
      global: { stubs: { Modal: { template: "<div><slot /></div>" } } },
    });
    await flushPromises();
    const link = wrapper.get("input").element.value;
    expect(link).toBe(`https://forta.chat/invite?ref=${auth.address}`);
    expect(parseInviteUrl(link)).toEqual({ address: auth.address });
    expect(toDataURL).toHaveBeenCalledWith(link, expect.objectContaining({ margin: 4 }));
    expect(link).not.toContain(auth.privateKey);
    await wrapper.get("button").trigger("click");
    expect(copy).toHaveBeenCalledWith(link);
    expect(wrapper.get("img").attributes("src")).toBe("data:image/png;base64,QR");
  });

  it("shows a copyable link if QR generation fails", async () => {
    toDataURL.mockRejectedValueOnce(new Error("failed"));
    const wrapper = mount(ProfileQrModal, {
      props: { address: auth.address },
      global: { stubs: { Modal: { template: "<div><slot /></div>" } } },
    });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("profile.shareQrError");
    expect(wrapper.get("input").element.value).toContain(auth.address);
  });

  it("closes on account changes and hides the action without a valid address", async () => {
    const wrapper = mount(ShareProfileQrButton, {
      global: { stubs: { Modal: { template: "<div><slot /></div>" } } },
    });
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.findComponent(ProfileQrModal).exists()).toBe(true);
    auth.address = "";
    await nextTick();
    expect(wrapper.findComponent(ProfileQrModal).exists()).toBe(false);
    expect(wrapper.find("button").exists()).toBe(false);
  });
});
