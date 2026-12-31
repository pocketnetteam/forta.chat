// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const profiles: Record<string, { name: string; image?: string; k?: string[]; id?: number }> = {};
const rawRows: Record<string, { deleted?: boolean }> = {};
const loadUsersInfo = vi.fn<(addresses: string[], options?: object) => Promise<void>>();

vi.mock("@/app/providers/initializers/app-initializer", () => ({
  createAppInitializer: () => ({
    initApi: async () => {},
    loadUsersInfo,
    getUserData: (address: string) => profiles[address] ?? null,
    getRawUserProfile: (address: string) => rawRows[address] ?? null,
  }),
}));

import { useUserStore } from "../user-store";

describe("user-store — lookUpUser", () => {
  let store: ReturnType<typeof useUserStore>;

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    store = useUserStore();
    loadUsersInfo.mockReset().mockResolvedValue();
    for (const key of Object.keys(profiles)) delete profiles[key];
    for (const key of Object.keys(rawRows)) delete rawRows[key];
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("knows a person whose name is here, without asking", async () => {
    store.setUser("Anna", { address: "Anna", name: "Anna", about: "", image: "", site: "", language: "", cachedAt: Date.now() });
    expect(await store.lookUpUser("Anna")).toBe("found");
    expect(loadUsersInfo).not.toHaveBeenCalled();
  });

  it("asks the server itself, past its caches, and keeps the profile", async () => {
    profiles.Anna = { name: "Anna", image: "https://i.test/a.png", id: 7, k: Array.from({ length: 12 }, (_, i) => `key${i}`) };
    expect(await store.lookUpUser("Anna")).toBe("found");
    expect(loadUsersInfo).toHaveBeenCalledWith(["Anna"], { update: true, requireVerified: true });
    expect(store.getUser("Anna")).toMatchObject({ name: "Anna", image: "https://i.test/a.png" });
    expect(store.getCryptoIdentity("Anna")?.keys).toHaveLength(12);
  });

  it("asks again although there was no such account a moment ago", async () => {
    await store.loadUsersBatch(["New"]);
    expect(await store.lookUpUser("New")).toBe("missing");
    profiles.New = { name: "Just registered" };
    expect(await store.lookUpUser("New")).toBe("found");
  });

  it("tells a deleted account from a missing one, and does not ask twice", async () => {
    rawRows.Gone = { deleted: true };
    expect(await store.lookUpUser("Gone")).toBe("deleted");
    expect(await store.lookUpUser("Gone")).toBe("deleted");
    expect(loadUsersInfo).toHaveBeenCalledTimes(1);
  });

  it("does not call an account missing when nobody could be asked", async () => {
    loadUsersInfo.mockRejectedValue(new Error("Participant profile service unavailable"));
    expect(await store.lookUpUser("Anna")).toBe("unavailable");
    loadUsersInfo.mockResolvedValue();
    profiles.Anna = { name: "Anna" };
    expect(await store.lookUpUser("Anna")).toBe("found");
  });
});
