// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent } from "vue";

const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
const close = vi.fn();
vi.mock("../model/qr-connect-store", () => ({ useQrConnectStore: () => ({ close }) }));

const { loadScreen } = await import("./load-screen");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

it("loads a screen when it is opened, not before", async () => {
  const loader = vi.fn(async () => ({ __esModule: true, default: defineComponent({ template: "<p>here</p>" }) }));
  const Screen = loadScreen(loader);
  expect(loader).not.toHaveBeenCalled();
  const wrapper = mount({ components: { Screen }, template: "<div><Screen /></div>" });
  await flushPromises();
  expect(wrapper.text()).toBe("here");
});

it("says so when it cannot be loaded, and lets nothing stand open", async () => {
  const Screen = loadScreen(() => Promise.reject(new Error("offline")));
  mount(Screen, { global: { config: { errorHandler: () => undefined } } });
  await flushPromises();
  expect(toast).toHaveBeenCalledWith("qrConnect.notLoaded", "error");
  expect(close).toHaveBeenCalledTimes(1);
});
