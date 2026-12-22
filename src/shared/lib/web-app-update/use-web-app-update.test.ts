// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { defineComponent, nextTick } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { setActivePinia } from "pinia";
import { createTestingPinia } from "@pinia/testing";
import { useCallStore, CallStatus } from "@/entities/call";
import {
  useWebAppUpdate,
  parseRemoteBuildId,
  isBuildIdMismatch,
} from "./use-web-app-update";

function mountUpdate(options: Parameters<typeof useWebAppUpdate>[0] = {}) {
  let api!: ReturnType<typeof useWebAppUpdate>;
  const Comp = defineComponent({
    setup() {
      api = useWebAppUpdate(options);
      return () => null;
    },
  });
  const wrapper = mount(Comp);
  return { api, wrapper };
}

describe("parseRemoteBuildId / isBuildIdMismatch", () => {
  it("parses a valid payload", () => {
    expect(parseRemoteBuildId({ buildId: "abc" })).toBe("abc");
    expect(parseRemoteBuildId({ buildId: "" })).toBeNull();
    expect(parseRemoteBuildId(null)).toBeNull();
    expect(parseRemoteBuildId("x")).toBeNull();
  });

  it("detects mismatch only when both ids are present and differ", () => {
    expect(isBuildIdMismatch("a", "b")).toBe(true);
    expect(isBuildIdMismatch("a", "a")).toBe(false);
    expect(isBuildIdMismatch("a", null)).toBe(false);
    expect(isBuildIdMismatch("", "b")).toBe(false);
  });
});

describe("useWebAppUpdate", () => {
  beforeEach(() => {
    setActivePinia(createTestingPinia({ stubActions: false }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sets pending when version.json buildId differs", async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ buildId: "new-sha" }),
    });
    const { api, wrapper } = mountUpdate({
      enabled: true,
      buildId: "old-sha",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await flushPromises();
    expect(fetchFn).toHaveBeenCalled();
    expect(api.pending.value).toBe(true);
    expect(api.shouldShow.value).toBe(true);
    wrapper.unmount();
  });

  it("does not set pending when build ids match", async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ buildId: "same" }),
    });
    const { api, wrapper } = mountUpdate({
      enabled: true,
      buildId: "same",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await flushPromises();
    expect(api.pending.value).toBe(false);
    expect(api.shouldShow.value).toBe(false);
    wrapper.unmount();
  });

  it("marks pending on vite:preloadError without swallowing the failed import", async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ buildId: "same" }),
    });
    const { api, wrapper } = mountUpdate({
      enabled: true,
      buildId: "same",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await flushPromises();

    const event = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(api.pending.value).toBe(true);
    wrapper.unmount();
  });

  it.each([CallStatus.incoming, CallStatus.connecting, CallStatus.connected])(
    "blocks a stale reload click during %s and allows it after hangup",
    async (status) => {
      const reloadFn = vi.fn();
      const fetchFn = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ buildId: "new" }),
      });
      const store = useCallStore();
      store.setActiveCall({
        callId: "c1",
        roomId: "!r",
        peerId: "@p",
        peerAddress: "Peer",
        peerName: "Peer",
        type: "voice",
        direction: "incoming",
        status,
        startedAt: Date.now(),
        endedAt: null,
      });

      const { api, wrapper } = mountUpdate({
        enabled: true,
        reloadFn,
        buildId: "old",
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      await flushPromises();
      expect(api.pending.value).toBe(true);
      expect(store.hasLiveCall).toBe(true);
      expect(api.shouldShow.value).toBe(false);

      api.reload();
      expect(reloadFn).not.toHaveBeenCalled();

      store.clearCall();
      await nextTick();
      expect(api.shouldShow.value).toBe(true);
      api.reload();
      expect(reloadFn).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    },
  );

  it("reload calls the injected reloadFn", async () => {
    const reloadFn = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ buildId: "same" }),
    });
    const { api, wrapper } = mountUpdate({
      enabled: true,
      buildId: "same",
      fetchFn: fetchFn as unknown as typeof fetch,
      reloadFn,
    });
    await flushPromises();
    api.reload();
    expect(reloadFn).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("does nothing when disabled", async () => {
    const fetchFn = vi.fn();
    const { api, wrapper } = mountUpdate({
      enabled: false,
      buildId: "old",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await flushPromises();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(api.pending.value).toBe(false);
    wrapper.unmount();
  });
});
