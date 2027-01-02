// @vitest-environment happy-dom
/**
 * Sign-out or account switch while MatrixClientService is still getting a client:
 * what it was waiting for must not end in a client that syncs the old account,
 * next to the new one and with nobody left to stop it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncApi } from "matrix-js-sdk-bastyon/lib/sync.js";
import { connectMatrixWithRetry } from "@/entities/auth/lib/connect-matrix-with-retry";
import {
  advance, freshPhone, MIRROR, muteConsole, PRIMARY, savedAnswerKeys, settle, SimServer, startApp, useVirtualClock, type App,
} from "./first-sync-harness";
import { MatrixClientService } from "../matrix-client";

let app: App | null = null;
let service: MatrixClientService | null = null;

function newService(server: SimServer, onSync?: (state: string) => void): MatrixClientService {
  vi.stubGlobal("fetch", server.fetch);
  const s = new MatrixClientService(PRIMARY);
  s.setCredentials({ username: "u", password: "p", address: "addr" } as never);
  s.setHandlers({ onSync });
  service = s;
  return s;
}

/** Answers requests to `path` only after `ms`, or fails them then. */
function slow(server: SimServer, path: string, ms: number, fails = false): void {
  const real = server.fetch;
  let first = true;
  Object.assign(server, { fetch: async (...[url, init]: Parameters<typeof fetch>) => {
    if (String(url).includes(path) && first) {
      first = false;
      await new Promise((r) => setTimeout(r, ms));
      if (fails) throw new TypeError("Failed to fetch");
    }
    return real(url, init);
  } });
}

/** The SDK looks at the first request of a client only once the stored account is
 *  read: stopped before that, it leaves an unhandled AbortError. */
function handleFirstRequest(): void {
  const api = SyncApi.prototype as unknown as { doSyncRequest: (...args: unknown[]) => Promise<unknown> };
  const send = api.doSyncRequest;
  vi.spyOn(api, "doSyncRequest").mockImplementation(function (this: unknown, ...args) {
    const request = send.apply(this, args);
    request.catch(() => {});
    return request;
  });
}

beforeEach(async () => {
  freshPhone();
  useVirtualClock();
  muteConsole();
  handleFirstRequest();
  const { default: axios } = await import("axios");
  vi.spyOn(axios, "get").mockResolvedValue({ status: 200, data: {} } as never);
});
afterEach(async () => {
  app?.service.destroy();
  service?.destroy();
  app = service = null;
  await settle();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a destroyed MatrixClientService", () => {
  it.each(["/login", "/filter", "/versions"])("does not start to load the account it was signing in to (%s is slow)", async (path) => {
    const server = new SimServer({ buildMs: 5_000, bodyMs: 1_000 });
    slow(server, path, 3_000);
    const states: string[] = [];
    const s = newService(server, (state) => states.push(state));
    const init = s.init();
    await advance(1_000);
    s.destroy();
    await advance(20_000);
    await init;
    expect(server.syncs).toEqual([]);
    expect(states).toEqual([]);
    expect(s.client).toBeNull();
    const keys = savedAnswerKeys();
    await settle();
    expect(await keys).toEqual([]);
  });

  it("is not started again by the retry loop of the auth store", async () => {
    const server = new SimServer({ buildMs: 5_000, bodyMs: 1_000 });
    slow(server, "/login", 3_000, true);
    const s = newService(server);
    const connecting = connectMatrixWithRetry(s);
    await advance(1_000);
    s.destroy();
    await advance(20_000);
    expect(await connecting).toMatchObject({ ready: false });
    expect(server.syncs).toEqual([]);
    expect(s.client).toBeNull();
  });

  it.each([
    ["while it looks for a server that answers", false],
    ["while it signs in there", true],
  ])("does not move to another server: destroyed %s", async (_, signingIn) => {
    const server = new SimServer({ buildMs: 1_000, bodyMs: 500 });
    slow(server, MIRROR, 3_000);
    app = await startApp(server);
    await advance(30_000);
    server.fail(PRIMARY, "refused"); // the watchdog gives it up
    const { default: axios } = await import("axios");
    let answer!: () => void;
    const probe = vi.mocked(axios.get).mockImplementation(() => new Promise((r) => { answer = () => r({ status: 200, data: {} }); }));
    probe.mockClear();
    for (let i = 0; i < 90 && probe.mock.calls.length === 0; i++) await advance(1_000);
    expect(probe).toHaveBeenCalledTimes(1);
    const asked = server.syncs.length;
    if (signingIn) {
      answer();
      await advance(1_000);
    }
    app.service.destroy();
    vi.mocked(console.info).mockClear();
    answer();
    await advance(600_000, 5_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(server.syncs).toHaveLength(asked);
    expect(app.service.client).toBeNull();
    expect(console.info).not.toHaveBeenCalled(); // no server change in the log either
  });
});
