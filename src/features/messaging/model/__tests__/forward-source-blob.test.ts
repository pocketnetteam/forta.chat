// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readCache } = vi.hoisted(() => ({ readCache: vi.fn<(url: string) => Promise<Blob | null>>() }));
vi.mock("@/shared/lib/media-cache", () => ({ getMediaCache: () => ({ get: readCache }) }));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({ pcrypto: null }) }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({
    mxcToHttp: (mxc: string) => mxc.replace("mxc://", "https://media/"), getHomeserverUrl: () => "https://media",
  }),
}));
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: vi.fn() }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));

import { getDecryptedBlobForMessage } from "../use-file-download";

const photo = {
  roomId: "!room:server", senderId: "peter", timestamp: 1,
  fileInfo: { name: "a.jpg", type: "image/jpeg", size: 1, url: "mxc://server/a" },
};
const words = async () => (await getDecryptedBlobForMessage(photo))?.text();

describe("the original of a forward", () => {
  const download = vi.fn<(url: string) => Promise<Response>>();

  beforeEach(() => {
    download.mockReset().mockImplementation(async () => new Response("from the server"));
    vi.stubGlobal("fetch", download);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is not downloaded again when it was opened on this device before", async () => {
    readCache.mockResolvedValueOnce(new Blob(["from this device"]));
    expect(await words()).toBe("from this device");
    expect(readCache).toHaveBeenCalledWith("mxc://server/a");
    expect(download).not.toHaveBeenCalled();
  });

  it.each([
    ["it was never opened here", () => Promise.resolve(null)],
    ["the cache cannot be read", () => Promise.reject(new Error("InvalidStateError"))],
  ])("comes from the server when %s", async (_reason, answer) => {
    readCache.mockImplementationOnce(answer);
    expect(await words()).toBe("from the server");
  });
});
