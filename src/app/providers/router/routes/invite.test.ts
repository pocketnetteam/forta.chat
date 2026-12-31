// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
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

beforeEach(() => {
  localStorage.clear();
  toast.mockClear();
});

describe("/invite in a browser", () => {
  it("keeps the person for after the sign-in", async () => {
    expect(await open(`/invite?ref=${ADDRESS}`)).toBe("/welcome");
    expect(localStorage.getItem("bastyon-chat-referral")).toBe(ADDRESS);
    expect(toast).not.toHaveBeenCalled();
  });

  it("drops what is no address", async () => {
    for (const ref of ["", "x", `${ADDRESS}<script>`, "../../evil", "P".repeat(41)]) await open(`/invite?ref=${encodeURIComponent(ref)}`);
    await open("/invite");
    expect({ ...localStorage }).toEqual({});
  });

  it.each([`bw=1&pair=${CODE}`, `bw=2&pair=${CODE}`, `pair=${CODE.slice(3)}`, "bw=1"])(
    "starts nothing with a Bastywin code (%s), keeps none of it and says where it belongs", async (query) => {
      expect(await open(`/invite?ref=${ADDRESS}&${query}`)).toBe("/welcome");
      expect({ ...localStorage }).toEqual({});
      expect(toast).toHaveBeenCalledWith("pairing.scanInApp", "info", expect.any(Number));
    });
});
