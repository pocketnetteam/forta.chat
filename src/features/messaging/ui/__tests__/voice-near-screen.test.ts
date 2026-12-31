// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";
import type { Message } from "@/entities/chat";

/**
 * Voices and video circles load their file near the screen, not when they are
 * mounted: the scroller mounts all 50 rows of the window at once, and their
 * files kept a slow line busy long after the chat had opened.
 */

const download = vi.fn();
const seedLocalUrl = vi.fn();
vi.mock("../../model/use-file-download", () => ({
  useFileDownload: () => ({
    getState: () => ({ objectUrl: null, loading: false, error: null }), download, seedLocalUrl,
  }),
  invalidateDownloadCache: vi.fn(),
}));
vi.mock("../../model/use-audio-playback", () => ({
  useAudioPlayback: () => ({
    isActive: () => ref(false), isPlaying: () => ref(false), wasListened: () => false,
    state: ref("idle"), currentMessageId: ref(null), duration: ref(0), currentTime: ref(0), playbackRate: ref(1),
  }),
  playbackInfoFromMessage: vi.fn(),
}));
vi.mock("@/shared/lib/local-db", () => ({
  getChatDb: () => ({ listened: { isListened: async () => false } }),
}));
vi.mock("@/shared/lib/composables/use-video-state-preservation", () => ({ useVideoStatePreservation: vi.fn() }));

const VoiceMessage = (await import("../VoiceMessage.vue")).default;
const VideoCirclePlayer = (await import("../VideoCirclePlayer.vue")).default;

/** Every observer of the page, with the distance at which it reports. */
let observers: { margin: string; report: (...isIntersecting: boolean[]) => void }[] = [];
const bubble = (over: Partial<Message> = {}) => ({
  id: "$v", _key: "v", roomId: "!a:s", senderId: "peer", content: "", timestamp: 1, status: "sent",
  fileInfo: { name: "v.ogg", type: "audio/ogg", size: 10, url: "mxc://s/v", duration: 3 }, ...over,
}) as unknown as Message;

beforeEach(() => {
  observers = [];
  download.mockClear();
  seedLocalUrl.mockClear();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options: { rootMargin?: string } = {}) {
      observers.push({
        margin: options.rootMargin ?? "0px",
        report: (...states) => callback(states.map((isIntersecting) => ({ isIntersecting }))),
      });
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each([["voice", VoiceMessage], ["video circle", VideoCirclePlayer]])("a %s", (_name, component) => {
  it("loads its file when it comes near the screen", async () => {
    const message = bubble();
    const wrapper = mount(component, { props: { message, isOwn: false } });
    await vi.dynamicImportSettled();
    expect(download).not.toHaveBeenCalled();

    const near = observers.find((o) => o.margin === "400px")!;
    near.report(true);
    await wrapper.vm.$nextTick();
    expect(download).toHaveBeenCalledExactlyOnceWith(message, undefined, { automatic: true });
    wrapper.unmount();
  });
});

it("a video circle goes by the last of several changes reported at once", async () => {
  const wrapper = mount(VideoCirclePlayer, { props: { message: bubble(), isOwn: false } });
  const video = wrapper.find("video");
  const play = vi.spyOn(video.element, "play").mockResolvedValue();
  await video.trigger("canplay");
  observers.find((o) => o.margin === "0px")!.report(false, true);
  expect(play).toHaveBeenCalledOnce();
  wrapper.unmount();
});

it("a voice being sent plays from its local file and is not downloaded", async () => {
  const message = bubble({ status: "sending", fileInfo: { name: "v.ogg", type: "audio/ogg", size: 10, url: "blob:local" } } as Partial<Message>);
  const wrapper = mount(VoiceMessage, { props: { message, isOwn: true } });
  await wrapper.vm.$nextTick();
  observers.find((o) => o.margin === "400px")!.report(true);
  await wrapper.vm.$nextTick();
  expect(seedLocalUrl).toHaveBeenCalledWith("v", "blob:local");
  expect(download).not.toHaveBeenCalled();
  wrapper.unmount();
});
