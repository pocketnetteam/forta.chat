// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { describe, it, expect, afterEach, vi } from "vitest";
import { mount } from "@vue/test-utils";

import { bootStatus } from "@/app/model/boot-status";
import { PAYMENT_DB_NAME } from "@/shared/config";
import { tRaw } from "@/shared/lib/i18n";
import { resetCurrentVaultForTests } from "@/shared/lib/vault/current-vault";
import AppLoading from "../AppLoading.vue";

describe("AppLoading", () => {
  afterEach(() => bootStatus.reset());

  it("keeps the spinner with an 'opening chats' label while it covers the ready app", () => {
    bootStatus.setReady();
    const wrapper = mount(AppLoading);

    expect(wrapper.find(".animate-spin").exists()).toBe(true);
    expect(wrapper.text()).toContain(tRaw("boot.openingChats"));
  });

  it("clears the caches, but not the payments that are still open", async () => {
    const create = (name: string) => new Promise<void>((resolve) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => { request.result.close(); resolve(); };
    });
    await Promise.all([create("messages"), create("bastyon-chat-PMe"), create(PAYMENT_DB_NAME)]);
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    bootStatus.setError("no server");
    const wrapper = mount(AppLoading);

    await wrapper.findAll("button")[1].trigger("click");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect((await indexedDB.databases()).map((db) => db.name)).toEqual([PAYMENT_DB_NAME]);
  });

  it("clears the caches, but not the encrypted keys and not the count of wrong PINs", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    reload.mockClear();
    const kept = { "forta-chat:vault": "{}", "forta-chat:vault-data:abc": "sealed", "forta-chat:vault-tries": "{}" };
    for (const [key, value] of Object.entries({ ...kept, "bastyon-chat-users": "{}" })) localStorage.setItem(key, value);
    resetCurrentVaultForTests();
    bootStatus.setError("no server");
    await mount(AppLoading).findAll("button")[1].trigger("click");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect({ ...localStorage }).toEqual(kept);
    localStorage.clear();
    resetCurrentVaultForTests();
  });
});
