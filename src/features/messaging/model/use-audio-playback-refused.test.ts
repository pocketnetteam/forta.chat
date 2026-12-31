import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/lib/platform", () => ({ isNative: false }));
const openBugReport = vi.fn();
vi.mock("@/features/bug-report", () => ({ useBugReport: () => ({ open: openBugReport }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
const markListened = vi.fn(async () => {});
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true, getChatDb: () => ({ listened: { markListened } }),
}));
vi.mock("./use-file-download", () => ({ pinFileUrl: () => {}, unpinFileUrl: () => {} }));
const prefetchNextVoice = vi.fn();
vi.mock("./voice-queue", () => ({ prefetchNextVoice: () => prefetchNextVoice(), cancelPrefetch: () => {} }));
vi.mock("./voice-waveform", () => ({ ensureVoiceWaveform: () => {} }));
const voiceAsWav = vi.fn<(url: string) => Promise<Blob>>();
vi.mock("./voice-as-wav", () => ({ voiceAsWav: (url: string) => voiceAsWav(url) }));

/** How a browser reports a file that it does not play. Measured: Chromium 137 and
 *  160 / Firefox 155. The third is a file that fails after its header was read: the
 *  promise of play() stays open. */
type Report = "event, then play()" | "play(), then event" | "event only";

class FakeAudio {
  static all: FakeAudio[] = [];
  static report: Report;
  /** Files that it plays. */
  static plays = new Set<string>();
  error: { code: number } | null = null;
  networkState = 3;
  readyState = 0;
  currentTime = 0;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  onplay: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private url = "";
  private started: PromiseWithResolvers<void> | null = null;

  constructor() { FakeAudio.all.push(this); }
  get src() { return this.url; }
  set src(url: string) { this.url = url; this.load(); }
  removeAttribute() { this.url = ""; }
  pause() {}
  load() {
    this.settle("AbortError");
    this.error = null;
    this.playbackRate = this.defaultPlaybackRate;
  }
  play() {
    const { promise } = this.started = Promise.withResolvers<void>();
    const { url } = this;
    queueMicrotask(() => {
      if (url !== this.url) return;
      if (FakeAudio.plays.has(url)) {
        this.onplay?.();
        this.settle(null);
        return;
      }
      this.error = { code: FakeAudio.report === "event only" ? 3 : 4 };
      if (FakeAudio.report === "play(), then event") this.settle("NotSupportedError");
      setTimeout(() => {
        if (url !== this.url) return; // a new source drops the events of the old one
        this.onerror?.();
        if (FakeAudio.report === "event, then play()") this.settle("NotSupportedError");
      });
    });
    return promise;
  }
  private settle(error: string | null) {
    if (error) this.started?.reject(new DOMException("", error));
    else this.started?.resolve();
    this.started = null;
  }
}
vi.stubGlobal("Audio", FakeAudio);
vi.stubGlobal("AudioContext", class {
  state = "running";
  destination = {};
  createBuffer() { return {}; }
  createBufferSource() { return { connect: () => {}, start: () => {} }; }
});

import { resetAudioPlaybackForLogout, useAudioPlayback } from "./use-audio-playback";

const VOICE = {
  messageId: "voice", roomId: "room", objectUrl: "blob:webm", duration: 10,
  listenedId: "$voice", timestamp: 1, senderId: "peer",
};
const EVERY_WAY: Report[] = ["event, then play()", "play(), then event", "event only"];

describe("a voice message that <audio> refuses", () => {
  const player = useAudioPlayback();
  const revoked = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    vi.stubGlobal("URL", { createObjectURL: () => "blob:wav", revokeObjectURL: revoked });
    resetAudioPlaybackForLogout();
    for (const spy of [openBugReport, markListened, prefetchNextVoice, revoked]) spy.mockClear();
    FakeAudio.all = [];
    FakeAudio.report = "event, then play()";
    FakeAudio.plays = new Set(["blob:wav"]);
    voiceAsWav.mockReset().mockResolvedValue(new Blob(["wav"]));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A tap, and all that follows at once. */
  async function tap(voice = VOICE) {
    void player.play(voice);
    await vi.advanceTimersByTimeAsync(10);
  }

  describe.each(EVERY_WAY)("reported by %s", (report) => {
    beforeEach(() => { FakeAudio.report = report; });

    it("plays its decoded sound, in the element that the tap has unlocked", async () => {
      await tap();
      expect(player.state.value).toBe("playing");
      expect(voiceAsWav.mock.calls).toEqual([["blob:webm"]]);
      expect(FakeAudio.all.map(audio => audio.src)).toEqual(["blob:wav"]);
      expect(markListened.mock.calls).toEqual([["$voice"]]);
      expect(prefetchNextVoice).toHaveBeenCalledOnce();
      expect(openBugReport).not.toHaveBeenCalled();
    });

    it.each([
      ["cannot be decoded", () => voiceAsWav.mockRejectedValue(new DOMException("", "EncodingError"))],
      ["does not play as WAV either", () => FakeAudio.plays.clear()],
    ])("shows the failure at once when it %s, and the next tap tries again", async (_why, arrange) => {
      arrange();
      await tap();
      expect(player.state.value).toBe("failed");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(voiceAsWav).toHaveBeenCalledOnce();
      expect(markListened).not.toHaveBeenCalled();

      FakeAudio.plays.add("blob:wav");
      voiceAsWav.mockResolvedValue(new Blob(["wav"]));
      player.stop();
      await tap();
      expect(player.state.value).toBe("playing");
    });
  });

  it("keeps the chosen speed", async () => {
    player.playbackRate.value = 2;
    await tap();
    expect(FakeAudio.all[0].playbackRate).toBe(2);
    player.playbackRate.value = 1;
  });

  it("can be played again after its end, and its sound is let go when the player closes", async () => {
    await tap();
    player.state.value = "ended";
    await tap();
    expect(player.state.value).toBe("playing");
    expect(FakeAudio.all).toHaveLength(1);
    expect(revoked).not.toHaveBeenCalled();
    player.stop();
    expect(revoked.mock.calls).toEqual([["blob:wav"]]);
  });

  it("stays silent when it was stopped, or another voice was started, while it was decoded", async () => {
    const decoding = Promise.withResolvers<Blob>();
    voiceAsWav.mockReturnValue(decoding.promise);
    await tap();
    expect(player.state.value).toBe("loading");
    FakeAudio.plays.add("blob:mp3");
    await tap({ ...VOICE, messageId: "other", objectUrl: "blob:mp3" });
    decoding.resolve(new Blob(["wav"]));
    await vi.advanceTimersByTimeAsync(10);
    expect(player.state.value).toBe("playing");
    expect(player.currentMessageId.value).toBe("other");
    expect(FakeAudio.all.map(audio => audio.src)).toEqual(["", "blob:mp3"]);
  });

  it("gets time to be decoded on a slow phone, but not for ever", async () => {
    const decoding = Promise.withResolvers<Blob>();
    voiceAsWav.mockReturnValue(decoding.promise);
    await tap();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(player.state.value).toBe("loading");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(player.state.value).toBe("failed");
    decoding.resolve(new Blob(["wav"]));
    await vi.advanceTimersByTimeAsync(10);
    expect(player.state.value).toBe("failed");
    expect(FakeAudio.all[0].src).toBe("");
  });
});
