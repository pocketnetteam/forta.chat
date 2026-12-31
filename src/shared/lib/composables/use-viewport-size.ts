import { reactive, readonly } from "vue";

type Size = { width: number; height: number };
let size: Size | undefined;

/**
 * The size of the window, for what a component works out itself. One object for all.
 *
 * `window.innerWidth` makes the browser lay out the page before it answers. Each
 * message bubble used to ask for itself while the list of an opened chat was
 * being built: 50 layouts, every one of a longer list.
 */
export function useViewportSize(): Readonly<Size> {
  if (!size) {
    const shared = reactive({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", () => {
      shared.width = window.innerWidth;
      shared.height = window.innerHeight;
    });
    size = shared;
  }
  return readonly(size);
}
