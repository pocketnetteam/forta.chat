// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import { useInputBarHeight } from "./use-input-bar-height";

describe("useInputBarHeight", () => {
  let scope: EffectScope;
  let resized: (() => void) | undefined;
  const root = document.documentElement.style;
  const published = () => root.getPropertyValue("--message-input-height");
  const isPickerOpen = ref(false);
  let height = 61;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() { resized = undefined; }
    });
    isPickerOpen.value = false;
    height = 61;
    const bar = document.createElement("div");
    bar.getBoundingClientRect = () => ({ height }) as DOMRect;
    scope = effectScope();
    scope.run(() => useInputBarHeight(ref(bar), isPickerOpen));
  });
  afterEach(() => {
    scope.stop();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("changes nothing on <html> when a chat is opened and left", async () => {
    const change = vi.spyOn(root, "setProperty");
    await nextTick();
    scope.stop();
    expect(change).not.toHaveBeenCalled();
    expect(published()).toBe("");
  });

  it("follows the bar while the picker is open, and keeps its height while it closes", async () => {
    isPickerOpen.value = true;
    await nextTick();
    expect(published()).toBe("61px");

    height = 110; // a text of three lines
    resized?.();
    expect(published()).toBe("110px");

    isPickerOpen.value = false;
    await nextTick();
    expect(resized).toBeUndefined();
    expect(published()).toBe("110px");

    height = 61;
    isPickerOpen.value = true;
    await nextTick();
    expect(published()).toBe("61px");

    scope.stop(); // the chat is left
    expect(resized).toBeUndefined();
    expect(published()).toBe("");
  });
});
