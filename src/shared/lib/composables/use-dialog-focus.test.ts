// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { defineComponent, ref } from "vue";

const platform = vi.hoisted(() => ({ isNative: false }));
vi.mock("@/shared/lib/platform", () => platform);

import { useDialogFocus } from "./use-dialog-focus";

const Dialog = defineComponent({
  props: { empty: Boolean, show: { type: Boolean, default: true } },
  setup(props) {
    const root = ref<HTMLElement>();
    return { root, ...useDialogFocus(root, () => props.show) };
  },
  template: `
    <div v-if="show" ref="root" tabindex="-1" @keydown="keepInside">
      <template v-if="!empty">
        <button id="first" /><button id="off" disabled /><a id="link" href="#" /><button id="last" /><button id="hidden" hidden />
      </template>
    </div>`,
});
const open = (props = {}) => mount(Dialog, { props, attachTo: document.body });

/** Whether Tab stays with the browser, and where the focus is then. */
const tab = (shiftKey = false) => {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(event);
  return [event.defaultPrevented, document.activeElement!.id];
};
const focus = (id: string) => document.getElementById(id)!.focus();

enableAutoUnmount(afterEach);
beforeEach(() => {
  platform.isNative = false;
  document.body.innerHTML = '<button id="before"></button><input id="field">';
  // The DOM of the tests has no layout: everything but [hidden] counts as visible.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return (this.hidden ? [] : [{}]) as unknown as DOMRectList;
  });
});

describe("useDialogFocus", () => {
  it("takes the focus and gives it back", () => {
    focus("before");
    const dialog = open();
    expect(document.activeElement).toBe(dialog.element);
    dialog.unmount();
    expect(document.activeElement!.id).toBe("before");
  });

  it("leaves the focus to what has opened over it", () => {
    focus("before");
    const dialog = open();
    focus("field");
    dialog.unmount();
    expect(document.activeElement!.id).toBe("field");
  });

  it("does the same for a dialog whose component stays", async () => {
    focus("before");
    const dialog = open({ show: false });
    expect(document.activeElement!.id).toBe("before");
    await dialog.setProps({ show: true });
    expect(document.activeElement).toBe(dialog.element);
    await dialog.setProps({ show: false });
    expect(document.activeElement!.id).toBe("before");
    focus("field");
    dialog.unmount(); // it was closed before: the focus is somewhere else by now
    expect(document.activeElement!.id).toBe("field");
  });

  it("keeps Tab inside, past what is hidden or disabled", () => {
    open();
    expect(tab(true)).toEqual([true, "last"]);
    expect(tab()).toEqual([true, "first"]);
    expect(tab(true)).toEqual([true, "last"]);
    focus("link");
    expect(tab()).toEqual([false, "link"]);
    expect(tab(true)).toEqual([false, "link"]);
  });

  it("lets nobody out of a dialog without buttons, and leaves other keys alone", () => {
    const dialog = open({ empty: true });
    expect(tab()).toEqual([true, dialog.element.id]);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    dialog.element.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it("does not bring the keyboard of a phone back", () => {
    platform.isNative = true;
    focus("field");
    open().unmount();
    expect(document.activeElement!.id).not.toBe("field");
    platform.isNative = false;
    focus("field");
    open().unmount();
    expect(document.activeElement!.id).toBe("field");
  });

  it("bears that the element it came from is gone", () => {
    focus("before");
    const dialog = open();
    document.getElementById("before")!.remove();
    expect(() => dialog.unmount()).not.toThrow();
  });
});
