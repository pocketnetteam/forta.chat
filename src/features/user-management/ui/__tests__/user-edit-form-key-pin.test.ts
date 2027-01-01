// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

vi.mock("@/entities/auth", () => ({
  useAuthStore: () => ({ userInfo: { name: "Anna" }, address: "PAnna", privateKey: "aa".repeat(32) }),
}));
vi.mock("@/entities/user/model", () => ({
  useUserStore: () => ({ getUser: () => undefined, loadUserIfMissing: () => undefined }),
}));
vi.mock("@/features/qr-login", () => ({ AccountLoginQrModal: { template: "<div data-testid='qr' />" } }));
vi.mock("@/features/user-profile", () => ({ ShareProfileQrButton: { template: "<i />" } }));
vi.mock("../ShowPrivateKeyDialog.vue", () => ({
  default: { props: ["show"], template: "<div v-if='show' data-testid='text' />" },
}));

import { pinPrompt } from "@/shared/lib/app-lock/pin-prompt";
import { seedAccounts, seedWithPin } from "@/test-utils/locked-app";
import UserEditForm from "../UserEditForm.vue";

enableAutoUnmount(afterEach);
const WAYS = [["Show private key", "text"], ["Sign in on another device", "qr"]] as const;
const tap = async (form: VueWrapper, label: string): Promise<void> => {
  await form.findAll("button").find((button) => button.text().startsWith(label))!.trigger("click");
  await flushPromises();
};
const show = (): VueWrapper => mount(UserEditForm, { global: { stubs: { Avatar: true, Spinner: true } } });

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  pinPrompt.value?.answer(false);
  seedAccounts();
});

describe("the private key, as text and as a code", () => {
  it.each(WAYS)("%s: shown after the PIN, not to whoever just holds the unlocked device", async (label, id) => {
    await seedWithPin();
    const form = show();
    const isShown = (): boolean => form.find(`[data-testid=${id}]`).exists();
    await tap(form, label);
    pinPrompt.value!.answer(false);
    await flushPromises();
    expect(isShown()).toBe(false);
    await tap(form, label);
    expect(isShown()).toBe(false);
    pinPrompt.value!.answer(true);
    await flushPromises();
    expect(isShown()).toBe(true);
  });

  it.each(WAYS)("%s: at once where there is no PIN", async (label, id) => {
    seedAccounts();
    const form = show();
    await tap(form, label);
    expect([pinPrompt.value, form.find(`[data-testid=${id}]`).exists()]).toEqual([null, true]);
  });
});
