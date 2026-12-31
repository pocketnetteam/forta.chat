import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { useViewportSize } from "@/shared/lib/composables/use-viewport-size";

/** Lower than nearly every row: rather a few rows too many than a gap at the top. */
const LOW_ROW_PX = 40;

export interface FirstPicture<T> {
  /** The rows to draw now, newest first. */
  drawnRows: ComputedRef<T[]>;
  /** Older rows are still missing in the list. */
  isFirstPicture: Readonly<Ref<boolean>>;
  /** A chat is being opened. */
  startFirstPicture: () => void;
}

/**
 * An opened chat draws the newest screenful of its rows first, and the others as
 * soon as that picture is on the screen. They lie above it and move nothing, but
 * are more than half of the work the user would wait for.
 *
 * `anchor` is the index of a row the chat opens at (the unread banner), or -1:
 * the picture then reaches a screenful beyond it.
 */
export function useFirstPicture<T>(rows: Readonly<Ref<T[]>>, anchor: Readonly<Ref<number>>): FirstPicture<T> {
  const viewport = useViewportSize();
  const isFirstPicture = ref(false);

  watch(() => isFirstPicture.value && rows.value.length > 0, (hasRows) => {
    if (!hasRows) return;
    // A task of its own after the frame that paints them.
    requestAnimationFrame(() => setTimeout(() => { isFirstPicture.value = false; }));
  }, { flush: "post" });

  return {
    drawnRows: computed(() => isFirstPicture.value
      ? rows.value.slice(0, anchor.value + 1 + Math.ceil(viewport.height / LOW_ROW_PX))
      : rows.value),
    isFirstPicture,
    startFirstPicture: () => { isFirstPicture.value = true; },
  };
}
