import { ref, onUnmounted, watch, type Ref } from "vue";

/** `targetRef` may get its element late: a photo has one only when its message
 *  is decrypted, which can be while it is on the screen. */
export function useLazyLoad(targetRef: Ref<HTMLElement | undefined>, rootMargin = "200px") {
  const isVisible = ref(false);
  let observer: IntersectionObserver | undefined;

  watch(targetRef, (target) => {
    observer?.disconnect();
    if (!target || isVisible.value) return;
    observer = new IntersectionObserver(
      (entries) => {
        // It may report several changes at once, the last one is how it is now.
        if (entries[entries.length - 1].isIntersecting) {
          isVisible.value = true;
          observer?.disconnect();
        }
      },
      { rootMargin, threshold: 0 }
    );
    observer.observe(target);
  }, { flush: "post" });

  onUnmounted(() => {
    observer?.disconnect();
  });

  return { isVisible };
}
