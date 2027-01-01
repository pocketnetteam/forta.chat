import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";
import { isNative } from "@/shared/lib/platform";

const FOCUSABLE = "button:not(:disabled), a[href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex='-1'])";
const TEXT_FIELD = "input, textarea, [contenteditable]";

/** For a dialog: takes the focus when it opens, keeps Tab inside (`keepInside` on
 *  keydown), and gives the focus back at the end. Without `isOpen` the dialog is
 *  open for as long as its component is there. */
export function useDialogFocus(root: Ref<HTMLElement | undefined>, isOpen: () => boolean = () => true) {
  let before: Element | null = null;

  const takeFocus = () => {
    before = document.activeElement;
    root.value?.focus({ preventScroll: true });
  };
  const giveBack = () => {
    if (!(before instanceof HTMLElement) || !before.isConnected) return;
    // Something that opened meanwhile, such as the question for the PIN, has it.
    const { activeElement } = document;
    if (activeElement && activeElement !== document.body && !root.value?.contains(activeElement)) return;
    // On a phone the keyboard would jump up.
    if (isNative && before.matches(TEXT_FIELD)) return;
    before.focus({ preventScroll: true });
  };
  onMounted(() => { if (isOpen()) takeFocus(); });
  watch(isOpen, (open) => { if (open) takeFocus(); else giveBack(); }, { flush: "post" });
  onBeforeUnmount(() => { if (isOpen()) giveBack(); });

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
