// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef, type EffectScope } from "vue";

vi.mock("@/shared/lib/haptics", () => ({ hapticImpact: async () => undefined }));
import { useRowReveal } from "../use-row-reveal";

let scope: EffectScope;
let isRevealed: { value: boolean };
let hasRow: boolean;
const area = shallowRef<HTMLElement>();
let list: HTMLElement;

const touch = (type: string, x: number, y: number, fingers = 1): void => {
  const event = new Event(type, { bubbles: true });
  Object.assign(event, { touches: Array.from({ length: fingers }, () => ({ clientX: x, clientY: y })) });
  list.firstElementChild!.dispatchEvent(event);
};
const pull = (down: number, { side = 0, fingers = 1 } = {}): void => {
  touch("touchstart", 100, 200, fingers);
  touch("touchmove", 100 + side, 200 + down, fingers);
};
let time = 0;
const wheel = (deltaY: number, pause = 0): void => {
  time += pause;
  const event = new Event("wheel", { bubbles: true });
  Object.defineProperty(event, "timeStamp", { value: time });
  list.firstElementChild!.dispatchEvent(Object.assign(event, { deltaY }));
};
const scrollTo = (top: number): void => {
  list.scrollTop = top;
  list.dispatchEvent(new Event("scroll"));
};

beforeEach(() => {
  document.body.innerHTML = "<div id=area><div id=tab><div id=list><button></button></div></div></div>";
  list = document.getElementById("list")!;
  area.value = document.getElementById("area")!;
  hasRow = true;
  scope = effectScope();
  ({ isRevealed } = scope.run(() => useRowReveal(() => area.value, () => hasRow))!);
});
afterEach(() => scope.stop());

describe("the row above a list", () => {
  it("appears when the list is pulled down at its top, not by a touch, a swipe or two fingers", () => {
    pull(20);
    pull(80, { side: 60 });
    pull(80, { fingers: 2 });
    pull(-80);
    expect(isRevealed.value).toBe(false);
    pull(80, { side: 10 });
    expect(isRevealed.value).toBe(true);
  });

  it("does not appear while the finger only scrolls the list back to its top", () => {
    scrollTo(300);
    touch("touchstart", 100, 200);
    scrollTo(0);
    touch("touchmove", 100, 500);
    expect(isRevealed.value).toBe(false);
  });

  it("appears for a mouse wheel turned on at the top, after a pause", () => {
    scrollTo(300);
    wheel(-200, 1000);
    scrollTo(0);
    wheel(-200, 50); // the same turn that has brought the list to the top
    expect(isRevealed.value).toBe(false);
    wheel(-30, 500); // a trackpad: many small steps
    expect(isRevealed.value).toBe(false);
    wheel(-30, 50);
    expect(isRevealed.value).toBe(true);
  });

  it("goes when the list is scrolled away, not by a nudge", () => {
    pull(80);
    scrollTo(40);
    expect(isRevealed.value).toBe(true);
    scrollTo(120);
    expect(isRevealed.value).toBe(false);
  });

  it("goes when a list too short to scroll is pushed up, by a finger or the wheel", () => {
    pull(80);
    pull(-20);
    expect(isRevealed.value).toBe(true);
    pull(-80);
    expect(isRevealed.value).toBe(false);
    pull(80);
    wheel(120, 1000);
    expect(isRevealed.value).toBe(false);
  });

  it("is not waited for when there is nothing to show", () => {
    hasRow = false;
    pull(80);
    hasRow = true;
    expect(isRevealed.value).toBe(false);
  });

  it("follows the list when that is drawn anew, and lets go of it in the end", async () => {
    const removed = vi.spyOn(area.value!, "removeEventListener");
    area.value = undefined;
    await nextTick();
    expect(removed).toHaveBeenCalledTimes(4);
    pull(80);
    expect(isRevealed.value).toBe(false);
    area.value = document.getElementById("area")!;
    await nextTick();
    pull(80);
    expect(isRevealed.value).toBe(true);
  });
});
