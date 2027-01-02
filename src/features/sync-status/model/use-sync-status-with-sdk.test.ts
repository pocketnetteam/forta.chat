// @vitest-environment happy-dom
/** What the header says while the real SDK client goes through a network change or an old first answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createFirstSyncStore } from "@/entities/matrix/model/first-sync-store";
import {
  advance, freshPhone, muteConsole, PRIMARY, settle, SimServer, startApp, toChunks, useVirtualClock, type App,
} from "@/entities/matrix/model/__tests__/first-sync-harness";
import { isNetworkSwitch, onConnectivityChange } from "@/shared/lib/connectivity";
import { handleSdkSync, resetSyncStatus, useSyncStatus } from "./use-sync-status";

let app: App | null = null;
let online = true;
let unsubscribe = () => {};

const setOnline = async (value: boolean) => {
  online = value;
  window.dispatchEvent(new Event(value ? "online" : "offline"));
  await nextTick();
};

beforeEach(() => {
  freshPhone();
  useVirtualClock();
  muteConsole();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  setActivePinia(createPinia());
  resetSyncStatus();
});
afterEach(async () => {
  unsubscribe();
  app?.service.destroy();
  app = null;
  await settle();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("after the network was away for two seconds", () => {
  it.each([
    ["the old connection ends with an error", "error"],
    ["the old connection just falls silent", "silence"],
  ] as const)("%s: a working connection is shown as working within 15 s", async (_, how) => {
    const { rawStatus } = useSyncStatus();
    const server = new SimServer({ buildMs: 500, bodyMs: 100 });
    app = await startApp(server, { onSync: handleSdkSync });
    const { service } = app;
    unsubscribe = onConnectivityChange((change) => { if (isNetworkSwitch(change)) service.networkSwitched(); });
    await advance(70_000);
    expect(rawStatus.value).toBe("syncing");

    if (how === "error") server.fail(PRIMARY, "refused");
    else server.switchNetwork();
    await setOnline(false);
    await advance(2_000);
    expect(rawStatus.value).toBe("offline");
    server.recover(PRIMARY);
    await setOnline(true);
    await advance(15_000);
    expect(["syncing", "up_to_date"]).toContain(rawStatus.value);
  });
});

describe("a first answer saved ten hours ago", () => {
  it("does not count as current until the missed messages are in", async () => {
    const { rawStatus } = useSyncStatus();
    const server = new SimServer({ buildMs: 1_000, bodyMs: 100, catchUpMs: 60_000 });
    const save = createFirstSyncStore("@u:hs|f1").save(toChunks(server.firstBody()));
    await settle();
    await save;
    await advance(36_000_000, 3_600_000);

    app = await startApp(server, { onSync: handleSdkSync });
    await advance(20_000);
    expect(app.loadedAtS()).not.toBeNull();
    expect(["catching_up", "connecting"]).toContain(rawStatus.value);
    await advance(60_000);
    expect(["syncing", "up_to_date"]).toContain(rawStatus.value);
  });
});
