// @vitest-environment happy-dom
/**
 * A first load of minutes shows no sync state, which the sync watchdog took for
 * a dead server: it moved to the other one, where the load started from zero.
 * It has to wait for a load that goes on and still leave a server that is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advance, freshPhone, MIRROR, muteConsole, PRIMARY, settle, SimServer, startApp, untilLoaded, useVirtualClock,
  type App, type ServerOptions,
} from "./first-sync-harness";

let app: App | null = null;

async function start(o: ServerOptions): Promise<{ server: SimServer; app: App }> {
  const server = new SimServer(o);
  app = await startApp(server);
  return { server, app };
}

const mirrorAskedAtS = (server: SimServer) => server.syncs.find((r) => r.host === MIRROR)?.atS ?? null;

beforeEach(() => {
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

describe("a first load that takes minutes is computed once", () => {
  it.each<[string, ServerOptions]>([
    ["nothing fails", { buildMs: 270_000, bodyMs: 60_000 }],
    ["the first request fails after 5 s", { buildMs: 270_000, bodyMs: 60_000, cutAfter: (n) => (n === 0 ? 5_000 : null) }],
    ["the proxy cuts a wait after 180 s", { buildMs: 270_000, bodyMs: 160_000, bodyPieces: 200, proxyLimitMs: 180_000 }],
    ["the same, 20 MB at 0.7 Mbit/s", { buildMs: 270_000, bodyMs: 230_000, bodyPieces: 200, proxyLimitMs: 180_000 }],
    ["the proxy cuts a wait after 60 s", { buildMs: 330_000, bodyMs: 90_000, bodyPieces: 200, proxyLimitMs: 60_000 }],
    ["the server needs longer than one request may wait", { buildMs: 420_000, bodyMs: 60_000 }],
  ])("%s", async (_, o) => {
    const { server, app: a } = await start(o);
    const loadedAtS = await untilLoaded(a);
    expect(server.computations).toBe(1);
    expect(mirrorAskedAtS(server)).toBeNull();
    // Server time + download + the pause before the last repeated request.
    expect(loadedAtS).toBeLessThan((o.buildMs + o.bodyMs) / 1000 + 20);
  });

  it("no connection lives long enough for wait and download together", async () => {
    const { server, app: a } = await start({
      buildMs: 270_000, bodyMs: 90_000, bodyPieces: 90, cutAfter: () => 100_000,
    });
    expect(await untilLoaded(a)).not.toBeNull();
    expect(server.computations).toBe(1);
  });
});

describe("a server that is gone during the first load is left", () => {
  /** [what happens, when, seconds until the other server is asked] */
  it.each([
    ["it refuses connections while it builds the answer", "refused", 60, 45],
    ["it falls silent while it builds the answer", "silent", 60, 360],
    ["it refuses connections in the middle of the download", "refused", 290, 45],
    ["it falls silent in the middle of the download", "silent", 290, 170],
  ] as const)("%s", async (_, fault, atS, withinS) => {
    const { server, app: a } = await start({ buildMs: 270_000, bodyMs: 60_000 });
    await advance(atS * 1000 - server.nowS() * 1000);
    server.fail(PRIMARY, fault);
    await advance(withinS * 1000);
    expect(mirrorAskedAtS(server)).not.toBeNull();
    expect(await untilLoaded(a)).not.toBeNull();
  });

  it.each([
    ["/sync fails at once", "busy", 60],
    ["/sync gets no answer, everything else works", "stuck", 610],
    ["every download freezes after a few KB", "freezing", 400],
  ] as const)("%s", async (_, fault, withinS) => {
    const server = new SimServer({ buildMs: 5_000, bodyMs: 2_000 });
    server.fail(PRIMARY, fault);
    app = await startApp(server);
    await advance(withinS * 1000);
    expect(mirrorAskedAtS(server)).not.toBeNull();
    expect(await untilLoaded(app)).not.toBeNull();
  });

  it("with no other server either, it goes on with the same one as soon as that is back", async () => {
    const { server, app: a } = await start({ buildMs: 100_000, bodyMs: 10_000 });
    await advance(60_000);
    for (const host of [PRIMARY, MIRROR]) server.fail(host, "refused");
    await advance(1_200_000);
    expect(a.service.client).not.toBeNull();
    server.recover(PRIMARY);
    expect(await untilLoaded(a, 200_000)).not.toBeNull();
  });
});

describe("after the first load, on a small account", () => {
  it.each([
    ["refuses connections", "refused", 45],
    ["falls silent", "silent", 200],
  ] as const)("a server that %s is left as before", async (_, fault, withinS) => {
    const { server, app: a } = await start({ buildMs: 1_000, bodyMs: 500 });
    await advance(100_000);
    expect(a.loadedAtS()).toBeLessThan(5);
    server.fail(PRIMARY, fault);
    await advance(withinS * 1000);
    expect(mirrorAskedAtS(server)).not.toBeNull();
    // The account is on the phone: the other server is only asked for the news.
    expect(server.first).toHaveLength(1);
  });
});
