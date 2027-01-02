/**
 * A row above a list that appears when the list is pulled down at its top, with
 * a finger or a mouse wheel, and goes when the list is pushed up again, whether
 * or not it is long enough to scroll. The row takes its place in the layout, so
 * the list never covers it.
 */
import { onScopeDispose, ref, watch, type Ref } from "vue";
import { hapticImpact } from "@/shared/lib/haptics";

const PULL_PX = 56;
/** Less than one notch of a mouse wheel, which is 53 to 120 by system and zoom. */
const WHEEL_PX = 50;
/** Turning the wheel to get to the top must not pull right on: that takes a pause. */
const WHEEL_PAUSE_MS = 200;
const SCROLL_AWAY_PX = 80;

/** Nothing between the finger and the area can scroll further up. */
function isAtTop(target: EventTarget | null, area: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== area; el = el.parentElement) {
    if (el.scrollTop > 0) return false;
  }
  return true;
}

/** `hasRow`: false when there is nothing to reveal. */
export function useRowReveal(area: () => HTMLElement | undefined, hasRow: () => boolean): { isRevealed: Ref<boolean> } {
  const isRevealed = ref(false);
  let touch: { x: number; y: number; isPull: boolean } | null = null;
  let wheel = { at: 0, sum: 0, isPull: false };
  let detach: (() => void) | undefined;

  function reveal(): void {
    if (isRevealed.value || !hasRow()) return;
    isRevealed.value = true;
    void hapticImpact("LIGHT").catch(() => undefined);
  }

  function attach(el: HTMLElement): () => void {
    const onTouchStart = (event: TouchEvent): void => {
      const [finger, second] = event.touches;
      touch = second ? null : { x: finger.clientX, y: finger.clientY, isPull: isAtTop(event.target, el) };
    };
    const onTouchMove = (event: TouchEvent): void => {
      if (!touch) return;
      const down = event.touches[0].clientY - touch.y;
      const sideways = Math.abs(event.touches[0].clientX - touch.x);
      if (Math.abs(down) < Math.max(PULL_PX, 2 * sideways)) return;
      if (down < 0) isRevealed.value = false;
      else if (touch.isPull) reveal();
      touch = null;
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.timeStamp - wheel.at > WHEEL_PAUSE_MS) wheel = { at: 0, sum: 0, isPull: isAtTop(event.target, el) };
      wheel.at = event.timeStamp;
      wheel.sum += event.deltaY;
      if (wheel.sum >= WHEEL_PX) isRevealed.value = false;
      else if (wheel.isPull && -wheel.sum >= WHEEL_PX) reveal();
    };
    const onScroll = (event: Event): void => {
      if (event.target instanceof Element && event.target.scrollTop > SCROLL_AWAY_PX) isRevealed.value = false;
    };
    const passive = { passive: true };
    el.addEventListener("touchstart", onTouchStart, passive);
    el.addEventListener("touchmove", onTouchMove, passive);
    el.addEventListener("wheel", onWheel, passive);
    el.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll, { capture: true });
    };
  }

  watch(area, (el) => {
    detach?.();
    detach = el && attach(el);
  }, { immediate: true });
  onScopeDispose(() => detach?.());
  return { isRevealed };
}
