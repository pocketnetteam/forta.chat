// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
vi.mock("@/pages/welcome", () => ({ default: { template: "<i />" } }));

import { route } from "./invite";

const ADDRESS = "PComputer1234567890123456789012345";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";

const open = async (path: string) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [route, { path: "/welcome", name: "WelcomePage", component: { template: "<i />" } }],
  });
  await router.push(path);
  return router.currentRoute.value.fullPath;
};

const onOpen = vi.fn();
const listener = (event: Event) => onOpen((event as CustomEvent).detail);

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  window.addEventListener("forta:open-link", listener);
});
afterEach(() => { window.removeEventListener("forta:open-link", listener); });

describe("/invite in a browser", () => {
  it("keeps the person for after the sign-in", async () => {
    expect(await open(`/invite?ref=${ADDRESS}`)).toBe("/welcome");
    expect(localStorage.getItem("bastyon-chat-referral")).toBe(ADDRESS);
    expect(toast).not.toHaveBeenCalled();
  });

  it("tells an app that is running already, with nothing of the link but the address", async () => {
    await open(`/invite?ref=${ADDRESS}&utm=x&evil=${encodeURIComponent("<script>")}`);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(`https://forta.chat/invite?ref=${ADDRESS}`);
  });

  it("drops what is no address", async () => {
    for (const ref of ["", "x", `${ADDRESS}<script>`, "../../evil", "P".repeat(41)]) await open(`/invite?ref=${encodeURIComponent(ref)}`);
    await open("/invite");
    expect({ ...localStorage }).toEqual({});
    expect(onOpen).not.toHaveBeenCalled();
  });

  it.each([`bw=1&pair=${CODE}`, `bw=2&pair=${CODE}`, `pair=${CODE.slice(3)}`, "bw=1"])(
    "starts nothing with a Bastywin code (%s), keeps none of it and says where it belongs", async (query) => {
      expect(await open(`/invite?ref=${ADDRESS}&${query}`)).toBe("/welcome");
      expect({ ...localStorage }).toEqual({});
      expect(toast).toHaveBeenCalledWith("pairing.scanInApp", "info", expect.any(Number));
      expect(onOpen).not.toHaveBeenCalled();
    });
});
