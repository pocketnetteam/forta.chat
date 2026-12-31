import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIRST_SYNC_PATIENCE_MS, FIRST_SYNC_PROCESSING_MS, FirstSyncLoad, SERVER_KEEPS_ANSWER_MS, type RequestEnd,
} from "../first-sync-load";

const MB = 1024 * 1024;

describe("FirstSyncLoad", () => {
  let load: FirstSyncLoad;
  const pass = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
  /** One request that waits, downloads and breaks; tells what the load made of it. */
  const request = (waitMs: number, bytes: number | null, end: RequestEnd) => {
    load.requested();
    pass(waitMs);
    if (bytes !== null) load.arriving(bytes);
    const reason = load.reasonToWait();
    return { reason, again: load.broken(end) };
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    load = new FirstSyncLoad(null);
  });
  afterEach(() => { vi.useRealTimers(); });

  describe("reasonToWait: what the watchdog has to leave alone", () => {
    it("is only about the first sync", () => {
      expect(load.reasonToWait()).toBeNull();
      load.requested();
      pass(60_000);
      load.arriving(MB);
      load.handedOver(false);
      load.processed();
      expect(load.reasonToWait()).toBeNull();
      expect(load.worthKeeping).toBe(false);
    });

    it("the server may compute for ten minutes, over all requests", () => {
      request(300_000, null, "silent");
      pass(5_000);
      load.requested();
      pass(FIRST_SYNC_PATIENCE_MS - 305_000 - 1);
      expect(load.reasonToWait()).toMatch(/building/);
      pass(1);
      expect(load.reasonToWait()).toBeNull();
    });

    it.each([
      ["hours without a network", () => { request(1_000, null, "cut"); pass(SERVER_KEEPS_ANSWER_MS + 1); }],
      ["hours asleep", () => { request(5 * 3_600_000, null, "asleep"); }],
      ["a download that outlasted the finished answer", () => {
        load.requested();
        load.arriving(MB);
        pass(700_000);
        load.broken("cut");
      }],
    ])("after %s the server starts over, and so does the wait", (_, before) => {
      before();
      load.requested();
      pass(FIRST_SYNC_PATIENCE_MS - 1);
      expect(load.reasonToWait()).toMatch(/building/);
    });

    it("an answer that arrives is waited for, however slow the line", () => {
      load.requested();
      pass(270_000);
      load.arriving(0);
      for (let bytes = 0; bytes < 20 * MB; bytes += MB / 4) {
        pass(60_000);
        load.arriving(bytes);
        expect(load.reasonToWait()).toMatch(/arriving/);
      }
    });

    it("a network that breaks every download after a few KB is not trusted for ever", () => {
      expect(request(0, 10_000, "silent").reason).toMatch(/arriving/);
      expect(request(0, 10_000, "cut").reason).toMatch(/arriving/);
      expect(request(0, 10_000, "silent").reason).toBeNull();
      expect(request(0, 2 * MB, "cut").reason).toMatch(/arriving/);
    });

    it("a download the phone itself broke does not count", () => {
      for (let i = 0; i < 5; i++) request(0, 10_000, i % 2 ? "switched" : "asleep");
      expect(request(0, 0, "cut").reason).toMatch(/arriving/);
    });

    it("the device may process for ten minutes, the user may think for ever", () => {
      load.handedOver(false);
      pass(FIRST_SYNC_PROCESSING_MS - 1);
      expect(load.reasonToWait()).toMatch(/processed/);
      pass(1);
      expect(load.reasonToWait()).toBeNull();
      load.askingUser();
      pass(24 * 3_600_000);
      expect(load.reasonToWait()).toMatch(/user/);
    });
  });

  describe("broken: whether the same server is asked again at once", () => {
    it("when the phone was the reason, or a real download was cut", () => {
      expect(request(0, null, "switched").again).toBe(true);
      expect(request(0, null, "asleep").again).toBe(true);
      expect(request(0, 5 * MB, "cut").again).toBe(true);
    });

    it("not when the server may be gone: the SDK checks that first", () => {
      expect(request(300_000, null, "silent").again).toBe(false);
      expect(request(0, 5 * MB, "silent").again).toBe(false);
      expect(request(180_000, null, "cut").again).toBe(false);
      expect(request(0, 10_000, "cut").again).toBe(false);
    });

    it("not for ever", () => {
      const again = [1, 2, 3, 4].map(() => request(0, 5 * MB, "cut").again);
      expect(again).toEqual([true, true, true, false]);
      expect(load.worthKeeping).toBe(false);
    });
  });

  describe("worthKeeping: a server that is only left when it is gone", () => {
    it.each([
      ["computed for minutes before a proxy cut the wait", 180_000, null, "cut"],
      ["computed for minutes before the proxy answered 504", 60_000, null, "refused"],
      ["was already sending the answer", 0, 5 * MB, "silent"],
      ["computed for minutes, and the download broke at once", 200_000, 0, "cut"],
    ] as const)("it %s", (_, waitMs, bytes, end) => {
      request(waitMs, bytes, end);
      expect(load.worthKeeping).toBe(true);
      pass(FIRST_SYNC_PATIENCE_MS);
      expect(load.worthKeeping).toBe(false);
    });

    it("not one that did nothing yet, or that refuses to go on", () => {
      request(2_000, null, "cut");
      expect(load.worthKeeping).toBe(false);
      request(180_000, null, "cut");
      request(100, null, "refused");
      expect(load.worthKeeping).toBe(false);
    });

    it("not one whose downloads freeze after a few KB", () => {
      for (let i = 0; i < 2; i++) request(180_000, 10_000, "silent");
      expect(load.worthKeeping).toBe(false);
    });
  });
});

describe("FirstSyncLoad.bigCatchUp", () => {
  const catchUpAfter = (waitMs: number, replayed: boolean) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const load = new FirstSyncLoad(null);
      load.requested();
      vi.setSystemTime(Date.now() + waitMs);
      load.handedOver(replayed);
      return load;
    } finally {
      vi.useRealTimers();
    }
  };

  it("only a big account or an old answer gives the next request more time", () => {
    expect(catchUpAfter(2_000, false).bigCatchUp).toBe(false);
    expect(catchUpAfter(270_000, false).bigCatchUp).toBe(true);
    const load = catchUpAfter(10, true);
    expect(load.bigCatchUp).toBe(true);
    expect(load.replaying).toBe(true);
    load.caughtUp();
    expect(load.bigCatchUp || load.replaying).toBe(false);
  });

  it("a big account is still one when its answer had to be downloaded twice", () => {
    const load = new FirstSyncLoad(null);
    load.requested();
    load.arriving(5 * MB);
    load.broken("cut");
    load.requested();
    load.arriving(20 * MB);
    load.handedOver(false);
    expect(load.bigCatchUp).toBe(true);
  });
});
