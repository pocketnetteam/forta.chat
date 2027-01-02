import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import type { UserLookup } from "@/entities/user";

const lookUpUser = vi.fn<(address: string) => Promise<UserLookup>>();
vi.mock("@/entities/user", () => ({ useUserStore: () => ({ lookUpUser }) }));
const isOnline = ref(true);
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline }) }));

import { useAccountLookup } from "./use-account-lookup";

let scope: EffectScope;
const open = () => scope.run(() => useAccountLookup("PAnna"))!;

beforeEach(() => {
  vi.useFakeTimers();
  lookUpUser.mockReset();
  isOnline.value = true;
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

describe("useAccountLookup", () => {
  it("says who is found once and asks no more", async () => {
    lookUpUser.mockResolvedValue("found");
    const state = open();
    expect(state.value).toBe("loading");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.value).toBe("found");
    expect(lookUpUser).toHaveBeenCalledTimes(1);
  });

  it("finds an account that is registered while the screen is open", async () => {
    lookUpUser.mockResolvedValueOnce("missing").mockResolvedValue("found");
    const state = open();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(state.value).toBe("missing");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.value).toBe("found");
  });

  it("asks at once when the connection is back", async () => {
    lookUpUser.mockResolvedValueOnce("unavailable").mockResolvedValue("found");
    isOnline.value = false;
    const state = open();
    await vi.advanceTimersByTimeAsync(100);
    expect(state.value).toBe("unavailable");
    isOnline.value = true;
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.value).toBe("found");
  });

  it("does not wait for ever for an answer", async () => {
    lookUpUser.mockReturnValue(new Promise(() => {}));
    const state = open();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.value).toBe("unavailable");
  });

  it("stops with the screen", async () => {
    lookUpUser.mockResolvedValue("missing");
    open();
    await vi.advanceTimersByTimeAsync(0);
    scope.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookUpUser).toHaveBeenCalledTimes(1);
  });
});
