// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advance, freshPhone, muteConsole, settle, SimServer, startApp, untilLoaded, useVirtualClock, type App,
} from "./first-sync-harness";

let app: App | null = null;

describe("Wi-Fi → mobile while the first answer is on its way", () => {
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

  /** 270 s on the server, then a download of 70 s. */
  it.each([
    ["the server is still computing", 100, 0],
    ["60 s of the download are done", 331, 0],
    ["the same, with a piece left in the phone's buffer", 331, 1],
  ])("%s: the answer is fetched on the new connection, not computed again", async (_, atS, bufferedAtSwitch) => {
    const server = new SimServer({ buildMs: 270_000, bodyMs: 70_000, bodyPieces: 70, bufferedAtSwitch });
    app = await startApp(server);
    await advance((atS - server.nowS()) * 1000);
    server.switchNetwork();
    app.service.networkSwitched();
    const loadedAtS = await untilLoaded(app);
    expect(server.computations).toBe(1);
    // At worst: 10 s to notice the dead download, then all of it once more.
    expect(loadedAtS).toBeLessThan(Math.max(270, atS + 11) + 70 + 5);
    expect(app.log.join()).not.toMatch(/RECONNECTING|ERROR/);
  });
});
