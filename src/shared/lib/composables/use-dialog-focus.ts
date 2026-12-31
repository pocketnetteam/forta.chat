import { onBeforeUnmount, onMounted, type Ref } from "vue";
import { isNative } from "@/shared/lib/platform";

const FOCUSABLE = "button:not(:disabled), a[href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex='-1'])";
const TEXT_FIELD = "input, textarea, [contenteditable]";

/** For a dialog that exists only while it is open: takes the focus, keeps Tab
 *  inside (`keepInside` on keydown), and gives the focus back at the end. */
export function useDialogFocus(root: Ref<HTMLElement | undefined>) {
  let before: Element | null = null;

  onMounted(() => {
    before = document.activeElement;
    root.value?.focus({ preventScroll: true });
  });
  onBeforeUnmount(() => {
    if (!(before instanceof HTMLElement) || !before.isConnected) return;
    // On a phone the keyboard would jump up.
    if (isNative && before.matches(TEXT_FIELD)) return;
    before.focus({ preventScroll: true });
  });

  const keepInside = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || !root.value) return;
    const all = Array.from(root.value.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
    const [first] = all;
    const last = all[all.length - 1];
    if (!first) return event.preventDefault();
    const { activeElement } = document;
    if (event.shiftKey && (activeElement === first || activeElement === root.value)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return { keepInside };
}
