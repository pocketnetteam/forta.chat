// @vitest-environment happy-dom
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { useLazyLoad } from "./use-lazy-load";

let report: (...isIntersecting: boolean[]) => void;
const disconnect = vi.fn();

beforeEach(() => {
  disconnect.mockClear();
  vi.stubGlobal("IntersectionObserver", class {
    disconnect = disconnect;
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      report = (...states) => callback(states.map((isIntersecting) => ({ isIntersecting })));
    }
    observe() {}
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const Box = defineComponent({
  setup() {
    const el = ref<HTMLElement>();
    const { isVisible } = useLazyLoad(el);
    return () => h("div", { ref: el }, isVisible.value ? "loads" : "waits");
  },
});

it("goes by the last of several changes reported at once", async () => {
  const wrapper = mount(Box);
  // Drawn below the screen, and onto it by the scroll right after.
  report(true, false);
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).toBe("waits");
  expect(disconnect).not.toHaveBeenCalled();

  report(false, true);
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).toBe("loads");
  expect(disconnect).toHaveBeenCalledOnce();
  wrapper.unmount();
});
