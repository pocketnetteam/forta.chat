import { beforeEach, describe, expect, it, vi } from "vitest";

const getUrlPreview = vi.fn(async (_url: string) => ({ title: "Forta Chat" }));
vi.mock("@/entities/matrix", () => ({ getMatrixClientService: () => ({ getUrlPreview }) }));

import { fetchPreview } from "./use-link-preview";

beforeEach(() => getUrlPreview.mockClear());

describe("fetchPreview", () => {
  it("asks the server about an ordinary link", async () => {
    expect(await fetchPreview("https://forta.chat/invite?ref=PAnna")).toMatchObject({ title: "Forta Chat" });
    expect(getUrlPreview).toHaveBeenCalledTimes(1);
  });

  it("never sends the server the code of a Bastywin link", async () => {
    expect(await fetchPreview("https://forta.chat/invite?ref=PComputer&bw=1&pair=Ab3_-fGh1jKlMnOpQrStUw")).toBeNull();
    expect(getUrlPreview).not.toHaveBeenCalled();
  });
});
