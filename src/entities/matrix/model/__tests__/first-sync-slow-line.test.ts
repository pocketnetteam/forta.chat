// @vitest-environment happy-dom
/**
 * A first load as it happened on 31 December 2026: a proxy that cuts the wait
 * after 180 s, then 20 MB at 27 KB/s, most of it with the app in the background.
 * The watchdog gave a healthy download up after 5 of its 12 minutes, the load
 * began again on the other server, and there Android froze the app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCachedMatrixHost, writeCachedMatrixHost } from "../matrix-session-cache";
import {
  advance, freshPhone, MIRROR, muteConsole, PRIMARY, settle, SimServer, sleep, startApp, untilLoaded, useVirtualClock,
  type App, type ServerOptions,
} from "./first-sync-harness";

/** SyncKeepAliveService: ends 20 minutes after the last sign of life, and Android
 *  refuses to start it from the background. */
const android = vi.hoisted(() => ({ endsAt: 0, inBackground: false, starts: 0, refused: 0, stops: 0 }));
const keepAliveRuns = () => Date.now() < android.endsAt;
vi.mock("@/shared/lib/platform", async (original) => ({ ...(await original<object>()), isAndroid: true }));
vi.mock("@capacitor/core", async (original) => {
  const core = await original<typeof import("@capacitor/core")>();
  const service = {
    start: async () => {
      const renewed = Date.now() < android.endsAt;
      if (!renewed && android.inBackground) { android.refused++; throw new Error("ForegroundServiceStartNotAllowedException"); }
      if (!renewed) android.starts++;
      android.endsAt = Date.now() + 20 * 60_000;
      return { renewed };
    },
    stop: async () => { android.stops++; android.endsAt = 0; },
  };
  return { ...core, registerPlugin: (name: string) => (name === "SyncKeepAlive" ? service : core.registerPlugin(name)) };
});

const MB = 1_000_000;
const OWNER: ServerOptions = { buildMs: 276_000, bodyMs: 740_000, bytes: 20 * MB, bodyPieces: 740, proxyLimitMs: 180_300 };
const SLEPT_MS = 5_647_000;

let app: App | null = null;

async function start(o: Partial<ServerOptions> = {}): Promise<{ server: SimServer; app: App }> {
  const server = new SimServer({ ...OWNER, ...o });
  writeCachedMatrixHost(MIRROR); // worked last time
  app = await startApp(server);
  return { server, app };
}
const until = (server: SimServer, atS: number) => advance((atS - server.nowS()) * 1000);
const hosts = (server: SimServer) => [...new Set(server.first.map((r) => r.host))];

beforeEach(() => {
  Object.assign(android, { endsAt: 0, inBackground: false, starts: 0, refused: 0, stops: 0 });
  freshPhone();
  useVirtualClock();
  muteConsole();
});
afterEach(async () => {
  app?.service.destroy();
  app = null;
  await settle();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("20 MB on a slow line, mostly in the background", () => {
  it.each([[27, 740], [8, 2_500]])("at %i KB/s they are computed and downloaded once, and the keep-alive holds to the end", async (_, bodyS) => {
    const { server, app: a } = await start({ bodyMs: bodyS * 1000 });
    await until(server, 211);
    android.inBackground = true;
    while (a.loadedAtS() === null && server.nowS() < 4_000) {
      await advance(10_000);
      if (a.loadedAtS() === null) expect(keepAliveRuns(), `at ${server.nowS()} s`).toBe(true);
    }
    expect(server.first.map((r) => [r.host, r.joined])).toEqual([[MIRROR, false], [MIRROR, true]]);
    expect(a.loadedAtS()).toBeLessThan(276 + bodyS + 15);
    expect(android).toMatchObject({ starts: 1, refused: 0, stops: 1 });
  });

  it("tell the user that the line is slow, and a fast line does not", async () => {
    const { app: slow } = await start();
    await untilLoaded(slow);
    const downloading = slow.progress.filter((p) => p.phase === "downloading");
    expect(downloading.filter((p) => p.bytes > MB).every((p) => p.slow)).toBe(true);
    slow.service.destroy();

    freshPhone();
    const { app: fast } = await start({ bodyMs: 120_000 });
    await untilLoaded(fast);
    expect(fast.progress.some((p) => p.phase === "downloading" && p.bytes > 15 * MB)).toBe(true);
    expect(fast.progress.some((p) => p.slow)).toBe(false);
  });
});

describe("the app was frozen for 94 minutes and finds a dead connection", () => {
  it.each([
    ["while the server was computing", 200],
    ["in the middle of the download", 500],
  ])("%s: the same server is asked again at once", async (_, atS) => {
    const { server, app: a } = await start();
    await until(server, atS);
    const asked = server.first.length;
    a.log.length = 0;
    await sleep(server, SLEPT_MS);
    const wokeAtS = server.nowS();
    await advance(1_000);
    expect(server.first).toHaveLength(asked + 1);
    expect(server.first.at(-1)).toMatchObject({ host: MIRROR, atS: wokeAtS });

    expect(await untilLoaded(a)).toBeLessThan(wokeAtS + 276 + 740 + 15);
    expect(hosts(server)).toEqual([MIRROR]);
    expect(server.computations).toBe(2);
    expect(a.log.join()).not.toMatch(/RECONNECTING|ERROR/);
  });

  it("and the log tells it", async () => {
    const { server, app: a } = await start();
    await until(server, 200);
    await sleep(server, SLEPT_MS);
    await untilLoaded(a);
    const steps = vi.mocked(console.info).mock.calls.map(([line]) => String(line).replace(/ \d+/g, " #"))
      .filter((line, i, all) => line.startsWith("[sync]") && !line.endsWith("bytes after # ms") && line !== all[i - 1]);
    expect(steps.map((line) => line.replace("[sync] ", "").replace("first /sync: ", ""))).toEqual([
      "server matrix.pocketnet.app → matrix.2.pocketnet.app: worked last time",
      "keep-alive: running",
      "request # to matrix.2.pocketnet.app",
      "ended after # s: Failed to fetch",
      "request # to matrix.2.pocketnet.app, # s after the first: the server may still have it",
      "ended after # s: the app was asleep; TypeError: network error",
      "request # to matrix.2.pocketnet.app, # s after the first: computed again",
      "keep-alive: running",
      "ended after # s: Failed to fetch",
      "request # to matrix.2.pocketnet.app, # s after the first: the server may still have it",
      "watchdog: no sync for # s on matrix.2.pocketnet.app, staying: the first answer is arriving",
      "watchdog: no sync for # s on matrix.2.pocketnet.app, staying: the first answer is arriving",
      "watchdog: no sync for # s on matrix.2.pocketnet.app, staying: the first answer is arriving",
      "answer after # ms, # bytes in # ms",
      "saved in # ms",
      "processed and stored in # s",
      "keep-alive: ended",
    ]);
  });

  it("a connection that survived goes on", async () => {
    const { server, app: a } = await start();
    await until(server, 200);
    vi.spyOn(server, "loseConnections").mockImplementation(() => {});
    await sleep(server, SLEPT_MS);
    const loadedAtS = await untilLoaded(a);
    expect(server.first).toHaveLength(2);
    expect(loadedAtS).toBeLessThan(200 + SLEPT_MS / 1000 + 740 + 15);
  });
});

describe("a download that breaks after many MB", () => {
  it("is repeated at once on the same server, the SDK does not notice", async () => {
    const { server, app: a } = await start({ cutAfter: (n) => (n === 1 ? 300_000 : null) });
    expect(await untilLoaded(a)).not.toBeNull();
    expect(hosts(server)).toEqual([MIRROR]);
    expect(a.log.filter((line) => /RECONNECTING|ERROR/.test(line))).toHaveLength(1); // the proxy
  });

  /** The network comes back while the watchdog looks for a server (190, 240 s), or at any other time. */
  it.each([
    ["no", "refused", 39], ["no", "refused", 200], ["a dead", "silent", 60], ["a dead", "silent", 190], ["a dead", "silent", 240],
  ] as const)("the phone has %s connection (%s) for %i s: it stays on its server", async (_, fault, outageS) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // the SDK's pauses
    const { server, app: a } = await start({ proxyLimitMs: undefined });
    await until(server, 600);
    for (const host of [PRIMARY, MIRROR]) server.fail(host, fault);
    await advance(outageS * 1000);
    for (const host of [PRIMARY, MIRROR]) server.recover(host);
    expect(await untilLoaded(a)).not.toBeNull();
    expect(hosts(server)).toEqual([MIRROR]);
    expect(readCachedMatrixHost([PRIMARY, MIRROR])).toBe(MIRROR);
  });

  it("a server that is gone after them is left, and the keep-alive holds through the change", async () => {
    const { server, app: a } = await start();
    await until(server, 600);
    android.inBackground = true;
    server.fail(MIRROR, "refused");
    await advance(60_000);
    expect(hosts(server)).toEqual([MIRROR, PRIMARY]);
    expect(keepAliveRuns()).toBe(true);
    expect(android).toMatchObject({ starts: 1, refused: 0, stops: 0 });
    expect(await untilLoaded(a)).not.toBeNull();
    expect(android).toMatchObject({ starts: 1, refused: 0, stops: 1 });
  });

  it("one that only stops sending /sync answers is left as well", async () => {
    const { server, app: a } = await start({ proxyLimitMs: undefined });
    await until(server, 600);
    server.fail(MIRROR, "refused");
    server.recover(MIRROR);
    server.fail(MIRROR, "busy");
    await advance(120_000);
    expect(hosts(server)).toEqual([MIRROR, PRIMARY]);
    expect(await untilLoaded(a)).not.toBeNull();
  });
});

it("a pause of 100 s in the download, as TCP needs it after a tunnel, loses nothing", async () => {
  const { server, app: a } = await start({ proxyLimitMs: undefined, pauseAfter: { bytes: 10 * MB, ms: 100_000 } });
  expect(await untilLoaded(a)).not.toBeNull();
  expect(server.first).toHaveLength(1);
});
