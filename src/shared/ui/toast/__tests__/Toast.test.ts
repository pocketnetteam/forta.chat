// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";
import { useToast } from "@/shared/lib/use-toast";
import Toast from "../Toast.vue";

const { toast, message, type, show } = useToast();
/** The way App.vue shows it. */
const Host = defineComponent(() => () => h(Toast, { message: message.value, type: type.value, show: show.value }));
const shown = (): string | undefined => document.querySelector("[role='status']")?.textContent?.trim();
const after = async (ms: number) => {
  vi.advanceTimersByTime(ms);
  await nextTick();
  return shown();
};

enableAutoUnmount(afterEach);
beforeEach(() => vi.useFakeTimers());

it("has no time limit of its own", async () => {
  const w = mount(Toast, { props: { message: "still here", show: false } });
  await w.setProps({ show: true });
  expect(await after(60_000)).toBe("still here");
  expect(w.emitted()).toEqual({});
});

it("stays as long as it was asked to, whatever came before it", async () => {
  mount(Host, { global: { stubs: { transition: true } } });
  toast("first");
  expect(await after(2000)).toBe("first");
  toast("second", "error", 6000);
  expect(await after(5900)).toBe("second");
  expect(await after(200)).toBeUndefined();
});
