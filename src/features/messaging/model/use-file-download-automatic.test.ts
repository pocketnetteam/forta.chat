// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { effectScope } from "vue";

/**
 * Media that bubbles load by themselves and the line of the open chat
 * (shared/lib/network/open-chat-line.ts): photos of the chat before went on
 * loading, and a chat opened on a slow line got its messages at a third of the
 * speed.
 */

vi.mock("@/shared/lib/platform", () => ({
  isNative: false, isElectron: false, isAndroid: false, isIOS: false, isWeb: true,
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: vi.fn(() => ({ pcrypto: null })) }));
vi.mock("@/shared/lib/matrix/functions", () => ({ hexEncode: (s: string) => s }));
vi.mock("@/entities/matrix", () => ({
  getMatrixClientService: () => ({ mxcToHttp: (mxc: string) => `https://hs.example/dl/${mxc.slice(6)}` }),
}));
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: vi.fn() }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (k: string) => k }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/shared/lib/media-cache", () => ({ getMediaCache: () => null }));

const { useFileDownload, revokeAllFileUrls, revokeFileUrlsOutsideRoom } = await import("./use-file-download");
const { loadMessagesFirst } = await import("@/shared/lib/network/open-chat-line");

const A = "!a:server";
const B = "!b:server";
const photo = (id: string, roomId = A) => ({
  id: `$${id}`, _key: id, roomId, senderId: "@u:server", content: `${id}.jpg`, timestamp: 1, status: "sent", type: "image",
  fileInfo: { name: `${id}.jpg`, type: "image/jpeg", size: 3, url: `mxc://server/${id}` },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}) as any;

/** Requests that end when the test says so, or when they are aborted. */
let requests: Map<string, { answer: () => void; stopped: boolean }>;
const consumer = () => {
  const scope = effectScope();
  return { scope, ...scope.run(() => useFileDownload())! };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("media that loads by itself", () => {
  let scopes: { stop: () => void }[] = [];
  const open = () => { const c = consumer(); scopes.push(c.scope); return c; };

  beforeEach(() => {
    requests = new Map();
    vi.stubGlobal("fetch", vi.fn((url: string, init: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
      const request = {
        stopped: false,
        answer: () => resolve({
          ok: true, status: 200, headers: { get: () => null },
          blob: async () => new Blob(["jpg"], { type: "image/jpeg" }),
        }),
      };
      requests.set(url.split("/").pop()!, request);
      init.signal?.addEventListener("abort", () => {
        request.stopped = true;
        reject(new DOMException("stopped", "AbortError"));
      });
    })));
    revokeAllFileUrls();
    revokeFileUrlsOutsideRoom(A);
  });
  afterEach(async () => {
    for (const request of requests.values()) request.answer();
    await settle();
    for (const scope of scopes) scope.stop();
    scopes = [];
  });

  it("waits for the messages of the open chat", async () => {
    const page = Promise.withResolvers<void>();
    void loadMessagesFirst(A, page.promise);
    const { download } = open();
    void download(photo("p1"), undefined, { automatic: true });
    void download(photo("tapped"));
    await settle();
    expect([...requests.keys()]).toEqual(["tapped"]);
    page.resolve();
    await settle();
    expect([...requests.keys()]).toEqual(["tapped", "p1"]);
  });

  it("stops when another chat needs the line; what the user tapped goes on", async () => {
    const { download, getState } = open();
    const automatic = download(photo("p1"), undefined, { automatic: true });
    void download(photo("tapped"));
    await settle();

    revokeFileUrlsOutsideRoom(B);
    void loadMessagesFirst(B, Promise.resolve());
    expect(await automatic).toBeNull();
    expect(requests.get("p1")!.stopped).toBe(true);
    expect(requests.get("tapped")!.stopped).toBe(false);
    expect(getState("p1")).toMatchObject({ loading: false, error: null, errorKind: null });
  });

  it("does not start for a chat that was left meanwhile", async () => {
    const { download, getState } = open();
    revokeFileUrlsOutsideRoom(B);
    expect(await download(photo("p1"), undefined, { automatic: true })).toBeNull();
    expect(requests.size).toBe(0);
    expect(getState("p1").error).toBeNull();
  });

  it("a chat that is left and opened again joins the download that still runs", async () => {
    const before = open();
    const first = before.download(photo("p1"), undefined, { automatic: true });
    await settle();
    revokeFileUrlsOutsideRoom(null);

    revokeFileUrlsOutsideRoom(A);
    const now = open();
    const second = now.download(photo("p1"), undefined, { automatic: true });
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);

    requests.get("p1")!.answer();
    const url = await second;
    expect(url).toMatch(/^blob:/);
    expect(await first).toBe(url);
    expect(now.getState("p1").objectUrl).toBe(url);
  });
});
