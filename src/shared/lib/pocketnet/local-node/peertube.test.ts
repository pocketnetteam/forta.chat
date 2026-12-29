import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_NODE_CONSTANTS as C } from "./constants";
import { LocalNodePeertube } from "./peertube";

const url = "https://video.example/api/v1/videos/1";
const reply = (data: unknown): Response => ({ ok: true, json: async () => data }) as Response;
const list = reply({ swarms: { main: { list: ["video.example"] } } });

describe("PeerTube enrichment", () => {
  const fetchImpl = vi.fn<typeof fetch>();
  let peertube: LocalNodePeertube;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchImpl.mockReset().mockResolvedValueOnce(list).mockResolvedValue(reply({ video: 1 }));
    peertube = new LocalNodePeertube({ fetchImpl });
  });

  afterEach(() => {
    peertube.destroy();
    vi.useRealTimers();
  });

  it("coalesces overlapping list/video requests and checks the exact host", async () => {
    const calls = Array.from({ length: 10 }, () => peertube.fetchVideosByUrls([
      url, url, "https://video.example.other.example/video.example",
    ]));
    expect((await Promise.all(calls))[0]).toEqual({ [url]: { video: 1 } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a stalled list on demand after cooldown and skips unverified videos", async () => {
    fetchImpl.mockReset().mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce(list).mockResolvedValue(reply(1));
    const first = peertube.fetchVideosByUrls([url]);
    await vi.advanceTimersByTimeAsync(C.PEERTUBE_VIDEO_HTTP_TIMEOUT_MS);
    await expect(first).resolves.toEqual({});
    await expect(peertube.fetchVideosByUrls([url])).resolves.toEqual({});
    expect(fetchImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(C.RETRY_COOLDOWN_MS);
    await expect(peertube.fetchVideosByUrls([url])).resolves.toEqual({ [url]: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("continues through larger feeds when the first batch completes quickly", async () => {
    const urls = Array.from({ length: 20 }, (_, i) => url + i);
    const videos = await peertube.fetchVideosByUrls(urls);
    expect(Object.keys(videos)).toHaveLength(20);
    expect(fetchImpl).toHaveBeenCalledTimes(21);
  });

  it("evicts old videos even in a burst shorter than TTL", async () => {
    for (let i = 0; i <= C.CACHE_MAX_ENTRIES; i++) {
      await peertube.fetchVideosByUrls([url + i]);
    }
    await peertube.fetchVideosByUrls([url + C.CACHE_MAX_ENTRIES]);
    expect(fetchImpl).toHaveBeenCalledTimes(C.CACHE_MAX_ENTRIES + 2);
    await peertube.fetchVideosByUrls([url + 0]);
    expect(fetchImpl).toHaveBeenCalledTimes(C.CACHE_MAX_ENTRIES + 3);
  });

  it("bounds parallel enrichment and aborts unfinished reads on destroy", async () => {
    fetchImpl.mockImplementation(() => new Promise(() => undefined));
    const batch = peertube.fetchVideosByUrls(Array.from({ length: 100 }, (_, i) => url + i));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(C.PEERTUBE_MAX_PARALLEL + 1);
    peertube.destroy();
    await expect(batch).resolves.toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });
});
