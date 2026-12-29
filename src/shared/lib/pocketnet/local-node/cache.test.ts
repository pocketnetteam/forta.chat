import { describe, it, expect, vi } from "vitest";
import { LocalNodeCache } from "./cache";

describe("LocalNodeCache", () => {
  it("caches getnodeinfo and dedupes inflight", async () => {
    let now = 1_000;
    const cache = new LocalNodeCache({ now: () => now });
    const key = cache.cacheKey("getnodeinfo", []);
    expect(key).toBeTruthy();

    const produce = vi.fn(async () => ({ height: 1 }));
    const a = cache.wrap(key, "getnodeinfo", false, produce);
    const b = cache.wrap(key, "getnodeinfo", false, produce);
    await expect(Promise.all([a, b])).resolves.toEqual([{ height: 1 }, { height: 1 }]);
    expect(produce).toHaveBeenCalledTimes(1);

    const c = await cache.wrap(key, "getnodeinfo", false, produce);
    expect(c).toEqual({ height: 1 });
    expect(produce).toHaveBeenCalledTimes(1);

    now += 20_000;
    await cache.wrap(key, "getnodeinfo", false, produce);
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("does not revive or steal a newer entry after clear (success %s)", async (success) => {
    const cache = new LocalNodeCache();
    const key = cache.cacheKey("getuserprofile", [])!;
    let finish!: () => void;
    const previous = cache.wrap(key, "getuserprofile", false, () => new Promise((resolve, reject) => {
      finish = () => success ? resolve("old") : reject(new Error("stale"));
    })).catch(() => undefined);
    cache.clear();
    let complete!: (value: string) => void;
    const fresh = cache.wrap(key, "getuserprofile", false, () => new Promise<string>((resolve) => {
      complete = resolve;
    }));
    finish();
    await previous;
    expect(cache.get(key)).toBeUndefined();
    const duplicate = vi.fn(async () => "duplicate");
    const joined = cache.wrap(key, "getuserprofile", false, duplicate);
    complete("new");
    await expect(Promise.all([fresh, joined])).resolves.toEqual(["new", "new"]);
    expect(duplicate).not.toHaveBeenCalled();
  });

  it("skips cache for unknown methods", () => {
    const cache = new LocalNodeCache();
    expect(cache.cacheKey("unknownmethod", [])).toBeNull();
  });
});
