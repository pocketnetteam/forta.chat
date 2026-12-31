import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, freshPhone, muteConsole, settle, useVirtualClock } from "./first-sync-harness";

/** The Android side, as SyncKeepAlivePlugin.kt and its service behave: one service per process. */
const android = vi.hoisted(() => ({ running: false, inBackground: false, starts: 0, renewals: 0, stops: 0 }));
vi.mock("@/shared/lib/platform", () => ({ isAndroid: true, isNative: true, isIOS: false, isElectron: false }));
vi.mock("@capacitor/core", () => ({
  registerPlugin: () => ({
    start: async () => {
      if (android.running) { android.renewals++; return { renewed: true }; }
      if (android.inBackground) throw new Error("ForegroundServiceStartNotAllowedException");
      android.starts++;
      android.running = true;
      return { renewed: false };
    },
    stop: async () => { android.stops++; android.running = false; },
  }),
}));
vi.mock("../matrix-client", () => ({ MatrixClientService: class {} }));

const FIRST = "https://hs.test/_matrix/client/v3/sync?filter=f1&timeout=0";
const NEXT = `${FIRST}&since=s1`;
const answers = async () => new Response('{"next_batch":"s1"}');

/** A new page: the app was reloaded, or its renderer died and Android rebuilt the activity. */
async function newPage(base: typeof fetch = answers, onProgress?: (p: { phase: string }) => void) {
  vi.resetModules();
  const { SyncTransport } = await import("../sync-transport");
  const { createFirstSyncStore } = await import("../first-sync-store");
  const transport = new SyncTransport(onProgress, base);
  transport.useFirstSyncStore(createFirstSyncStore("@u:hs|f1"));
  return transport;
}

describe("first sync keep-alive", () => {
  beforeEach(() => {
    freshPhone();
    muteConsole();
    Object.assign(android, { running: false, inBackground: false, starts: 0, renewals: 0, stops: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs until the SDK has the account", async () => {
    const page = await newPage();
    await page.fetch(FIRST, {});
    expect(android.running).toBe(true);
    await page.fetch(NEXT, {});
    expect(android.running).toBe(false);
    await page.fetch(NEXT, {});
    expect(android.stops).toBe(1);
  });

  it("is ended by the page that comes after the one that started it", async () => {
    await (await newPage()).fetch(FIRST, {}); // the page dies here
    expect(android.running).toBe(true);
    const after = await newPage();
    await after.fetch(NEXT, {}); // the SDK had stored the account just in time
    expect(android.running).toBe(false);
  });

  it("covers the processing of a saved answer", async () => {
    await (await newPage()).fetch(FIRST, {});
    android.running = false; // the process was killed
    await (await newPage()).fetch(FIRST, {});
    expect(android.running).toBe(true);
  });

  it("is asked for again after a refusal in the background", async () => {
    const page = await newPage(vi.fn<typeof fetch>(answers).mockRejectedValueOnce(new TypeError("Failed to fetch")));
    android.inBackground = true;
    await page.fetch(FIRST, {}).catch(() => {});
    android.inBackground = false;
    await page.fetch(FIRST, {});
    expect(android.running).toBe(true);
  });

  it("is not started again and again once it has ended by itself", async () => {
    const page = await newPage(async () => { throw new TypeError("Failed to fetch"); });
    for (let i = 0; i < 5; i++) {
      await page.fetch(FIRST, {}).catch(() => {});
      await settle(2);
      android.running = false; // 20 minutes are over
    }
    expect(android.starts).toBe(1);
  });

  describe("while the answer arrives", () => {
    /** One piece a second; ends with the test. */
    const slowAnswer = (seconds: number) => async () => {
      let sent = 0;
      return new Response(new ReadableStream<Uint8Array>({
        pull: async (stream) => {
          await new Promise((r) => setTimeout(r, 1_000));
          stream.enqueue(new Uint8Array(1_000));
          if (++sent === seconds) stream.close();
        },
      }, { highWaterMark: 0 }));
    };
    const download = async (seconds: number) => {
      useVirtualClock();
      const page = await newPage(slowAnswer(seconds));
      void page.fetch(FIRST, {});
      await settle();
    };

    it("gets more time about once a minute, not with every piece", async () => {
      await download(600);
      await advance(599_000);
      expect(android).toMatchObject({ starts: 1, running: true });
      expect(android.renewals).toBeGreaterThanOrEqual(9);
      expect(android.renewals).toBeLessThanOrEqual(10);
    });

    it("is asked for again when it was refused or has ended, about once a minute as well", async () => {
      android.inBackground = true;
      const refused = vi.spyOn(console, "warn");
      await download(600);
      await advance(300_000);
      expect(android.starts).toBe(0);
      expect(refused.mock.calls.length).toBeLessThanOrEqual(6);
      android.inBackground = false;
      await advance(61_000);
      expect(android.running).toBe(true);
    });
  });

  it("is asked for again when the load starts over after a long time without a network", async () => {
    useVirtualClock();
    const page = await newPage(async () => { throw new TypeError("Failed to fetch"); });
    const request = async () => {
      const failed = page.fetch(FIRST, {}).catch(() => {});
      await settle();
      await failed;
    };
    await request();
    android.running = false; // 20 minutes are over
    await advance(30 * 60_000, 60_000);
    await request();
    expect(android.running).toBe(true);
    expect(android.starts).toBe(2);
  });

  it("does not run while the user is asked whether to try again", async () => {
    const phases: string[] = [];
    for (let i = 0; i < 3; i++) await (await newPage()).fetch(FIRST, {});
    const page = await newPage(answers, (p) => phases.push(p.phase));
    const next = page.fetch(FIRST, {});
    await vi.waitFor(() => expect(phases).toContain("failed"));
    expect(android.running).toBe(false);
    page.retryFirstSync();
    await next;
    expect(android.running).toBe(true);
  });
});
