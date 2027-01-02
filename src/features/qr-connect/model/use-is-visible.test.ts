// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import { flushPromises } from "@vue/test-utils";

const platform = vi.hoisted(() => ({ isNative: true }));
vi.mock("@/shared/lib/platform", () => platform);
let setActive: (isActive: boolean) => void;
const remove = vi.fn(async () => undefined);
const addListener = vi.fn(async (_event: string, listener: (state: { isActive: boolean }) => void) => {
  setActive = (isActive) => listener({ isActive });
  return { remove };
});
vi.mock("@capacitor/app", () => ({ App: { addListener } }));

const { useIsVisible } = await import("./use-is-visible");

let scope: EffectScope;
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.clearAllMocks();
  platform.isNative = true;
  setHidden(false);
  scope = effectScope();
});
afterEach(() => { scope.stop(); });

describe("useIsVisible", () => {
  it("follows the page and, in the app, the app", async () => {
    const isVisible = scope.run(useIsVisible)!;
    expect(isVisible.value).toBe(true);
    setHidden(true);
    expect(isVisible.value).toBe(false);
    setHidden(false);
    expect(isVisible.value).toBe(true);
    setActive(false);
    expect(isVisible.value).toBe(false);
    setActive(true);
    expect(isVisible.value).toBe(true);
  });

  it("knows a page that starts in the background", () => {
    platform.isNative = false;
    setHidden(true);
    expect(scope.run(useIsVisible)!.value).toBe(false);
    expect(addListener).not.toHaveBeenCalled();
  });

  it("stops listening with its owner, also when that ends at once", async () => {
    const isVisible = scope.run(useIsVisible)!;
    await flushPromises();
    scope.stop();
    expect(remove).toHaveBeenCalledTimes(1);
    setHidden(true);
    expect(isVisible.value).toBe(true);

    scope = effectScope();
    scope.run(useIsVisible);
    scope.stop();
    await flushPromises();
    expect(remove).toHaveBeenCalledTimes(2);
  });
});
