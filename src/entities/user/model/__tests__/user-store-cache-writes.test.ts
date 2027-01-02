// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

vi.mock("@/app/providers/initializers/app-initializer", () => ({ createAppInitializer: vi.fn() }));

import { setCurrentVault } from "@/shared/lib/vault";
import { useUserStore } from "../user-store";

const LS_KEY = "bastyon-chat-users";
const person = (address: string, name = `Name ${address}`) =>
  ({ address, name, about: "", image: "", site: "", language: "", cachedAt: 1 });
const setVisibility = (state: "hidden" | "visible") => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

const setItem = vi.spyOn(Storage.prototype, "setItem");

describe("stored profiles", () => {
  let store: ReturnType<typeof useUserStore>;
  const writes = () => setItem.mock.calls.filter(([key]) => key === LS_KEY).length;
  const stored = () => Object.keys(JSON.parse(localStorage.getItem(LS_KEY) ?? "{}"));

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    setActivePinia(createPinia());
    store = useUserStore();
    setItem.mockClear();
  });

  afterEach(() => {
    store.cleanup();
    Reflect.deleteProperty(document, "visibilityState");
    vi.useRealTimers();
  });

  /** The record is written as a whole: with a thousand people each write is a
   *  megabyte, and the profiles of a big account come in dozens of batches. */
  it("are written about every ten seconds while batches keep coming, not after each one", () => {
    for (let batch = 0; batch < 30; batch++) {
      store.setUsers([person(`P${batch}`)]);
      vi.advanceTimersByTime(900);
    }
    expect(writes()).toBe(2);
    vi.advanceTimersByTime(10_000);
    expect(writes()).toBe(3);
    expect(stored()).toHaveLength(30);
  });

  it("are written at once when the app goes to the background, and only if something changed", () => {
    store.setUser("A", person("A"));
    setVisibility("visible");
    expect(writes()).toBe(0);

    setVisibility("hidden");
    expect(stored()).toEqual(["A"]);

    setVisibility("hidden");
    vi.advanceTimersByTime(20_000);
    expect(writes()).toBe(1);
  });

  it("do not come back after a logout", () => {
    store.setUser("A", person("A"));
    store.cleanup();
    setVisibility("hidden");
    vi.advanceTimersByTime(20_000);
    expect(localStorage.getItem(LS_KEY)).toBeNull();
  });

  /** The record holds the contacts of every account on this device. */
  it("are neither read nor written nor deleted under the PIN of a single account", () => {
    localStorage.setItem(LS_KEY, JSON.stringify({ PHidden: person("PHidden", "Contact of the hidden account") }));
    setCurrentVault({ scope: "account" } as never);
    try {
      setActivePinia(createPinia());
      store = useUserStore();
      expect(store.getUser("PHidden")).toBeUndefined();
      store.setUser("A", person("A"));
      vi.advanceTimersByTime(20_000);
      setVisibility("hidden");
      store.cleanup();
      expect(stored()).toEqual(["PHidden"]);
    } finally {
      setCurrentVault(null);
    }
    store = useUserStore(createPinia());
    expect(store.getUser("PHidden")?.name).toBe("Contact of the hidden account");
  });
});
