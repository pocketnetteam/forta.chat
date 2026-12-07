// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";

vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: "ru" } }),
}));

vi.mock("../../model/use-audio-playback", () => ({
  interruptVoicePlayback: vi.fn(),
}));

import VoiceRecorder from "../VoiceRecorder.vue";

// Regression: the preview created a blob URL for every recording and never
// revoked it, so each recorded voice message stayed in memory.

let created: string[];
let revoked: string[];
let audios: { src: string; pause: ReturnType<typeof vi.fn> }[];

beforeEach(() => {
  created = [];
  revoked = [];
  audios = [];
  let n = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:test/${++n}`;
    created.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    revoked.push(url);
  });
  vi.stubGlobal(
    "Audio",
    class {
      src: string;
      onended: (() => void) | null = null;
      pause = vi.fn();
      play = vi.fn().mockResolvedValue(undefined);
      constructor(src: string) {
        this.src = src;
        audios.push(this);
      }
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const blob = () => new Blob(["x"], { type: "audio/webm" });

function mountRecorder() {
  return mount(VoiceRecorder, {
    props: { state: "preview", duration: 3, waveformData: [], recordedBlob: null },
  });
}

describe("VoiceRecorder preview blob URL", () => {
  it("revokes the previous URL when a new recording replaces it", async () => {
    const wrapper = mountRecorder();

    await wrapper.setProps({ recordedBlob: blob() });
    await wrapper.setProps({ recordedBlob: blob() });
    await nextTick();

    expect(created).toEqual(["blob:test/1", "blob:test/2"]);
    expect(revoked).toEqual(["blob:test/1"]);
    expect(audios[0].pause).toHaveBeenCalled();
    expect(audios[1].src).toBe("blob:test/2");
    wrapper.unmount();
  });

  it("revokes the URL when the recording is cleared", async () => {
    const wrapper = mountRecorder();

    await wrapper.setProps({ recordedBlob: blob() });
    await wrapper.setProps({ recordedBlob: null });

    expect(revoked).toEqual(["blob:test/1"]);
    wrapper.unmount();
    expect(revoked).toEqual(["blob:test/1"]); // not revoked twice
  });

  it("revokes the URL and stops playback on unmount", async () => {
    const wrapper = mountRecorder();
    await wrapper.setProps({ recordedBlob: blob() });

    wrapper.unmount();

    expect(revoked).toEqual(["blob:test/1"]);
    expect(audios[0].pause).toHaveBeenCalled();
  });

  it("unmount without a recording revokes nothing", () => {
    mountRecorder().unmount();
    expect(revoked).toEqual([]);
  });
});
