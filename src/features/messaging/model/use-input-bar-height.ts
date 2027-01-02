import { onScopeDispose, watch, type Ref } from "vue";

const HEIGHT_VAR = "--message-input-height";

/**
 * Tells the emoji picker how high the input bar is: on a phone the picker docks
 * above it (`computeMobileInputPanelStyle`).
 *
 * Only while the picker is open. A changed custom property on <html> makes the
 * browser work out the styles of every element of the page again, and every
 * opened chat used to pay for that twice (0px while the bar was still hidden,
 * then its height) before its messages were drawn.
 */
export function useInputBarHeight(bar: Ref<HTMLElement | null>, isPickerOpen: Ref<boolean>): void {
  let observer: ResizeObserver | null = null;
  const stop = () => {
    observer?.disconnect();
    observer = null;
  };

  // Runs before the picker is drawn. The last height stays when it closes: it is
  // still sliding out.
  watch(isPickerOpen, (open) => {
    stop();
    const el = bar.value;
    if (!open || !el) return;
    const publish = () => {
      document.documentElement.style.setProperty(HEIGHT_VAR, `${el.getBoundingClientRect().height}px`);
    };
    publish();
    observer = new ResizeObserver(publish);
    observer.observe(el);
  });

  onScopeDispose(() => {
    stop();
    document.documentElement.style.removeProperty(HEIGHT_VAR);
  });
}
