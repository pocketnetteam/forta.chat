// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import { useFirstPicture, type FirstPicture } from "./use-first-picture";

const SCREENFUL = 20; // 800 px
const list = (count: number) => Array.from({ length: count }, (_, i) => i);

describe("useFirstPicture", () => {
  let scope: EffectScope;
  let picture: FirstPicture<number>;
  const rows = ref<number[]>([]);
  const anchor = ref(-1);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "setTimeout"] });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    rows.value = [];
    anchor.value = -1;
    scope = effectScope();
    picture = scope.run(() => useFirstPicture(rows, anchor))!;
  });
  afterEach(() => {
    scope.stop();
    vi.useRealTimers();
  });

  it("draws the newest screenful of an opened chat, then all of it", async () => {
    picture.startFirstPicture();
    vi.advanceTimersByTime(5_000); // the history is still on its way
    rows.value = list(50);
    await nextTick();
    expect(picture.drawnRows.value).toEqual(list(SCREENFUL));
    expect(picture.isFirstPicture.value).toBe(true);

    vi.advanceTimersByTime(17);
    expect(picture.drawnRows.value).toEqual(list(50));
    expect(picture.isFirstPicture.value).toBe(false);
  });

  it("reaches a screenful beyond the unread banner the chat opens at", async () => {
    picture.startFirstPicture();
    anchor.value = 12;
    rows.value = list(50);
    await nextTick();
    expect(picture.drawnRows.value).toEqual(list(12 + 1 + SCREENFUL));
  });

  it("does so for a chat whose rows are there at once", async () => {
    rows.value = list(50);
    picture.startFirstPicture();
    await nextTick();
    expect(picture.drawnRows.value).toHaveLength(SCREENFUL);
    vi.advanceTimersByTime(17);
    expect(picture.drawnRows.value).toHaveLength(50);
  });

  it("leaves an open chat alone: older pages and new messages come in whole", async () => {
    rows.value = list(50);
    await nextTick();
    expect(picture.drawnRows.value).toHaveLength(50);
    rows.value = list(120);
    expect(picture.drawnRows.value).toHaveLength(120);
  });
});
