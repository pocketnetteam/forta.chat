// @vitest-environment happy-dom
/** Stores, the router and the Matrix client, and with it the first sync, exist only once the lock is passed. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  passLock: vi.fn(),
  setupProviders: vi.fn(async () => undefined),
  createdApp: vi.fn(),
}));
vi.mock("@/app/model/lock-gate", () => ({ passLock: h.passLock, noPinWasLost: async () => undefined }));
vi.mock("@/app/providers", () => ({ setupProviders: h.setupProviders }));
vi.mock("@/app/providers/chat-scripts", () => ({ setupChatScripts: async () => undefined }));
vi.mock("@/app/ui/app-loading", () => ({ AppLoading: { render: () => null } }));
vi.mock("../App.vue", () => ({ default: { setup: h.createdApp, render: () => null } }));

const nothingHasStarted = () => {
  expect(h.setupProviders).not.toHaveBeenCalled();
  expect(h.createdApp).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  document.body.innerHTML = '<div id="appLoading"></div><div id="app"></div>';
});

describe("the start of the app", () => {
  it("waits for the lock", async () => {
    let pass!: () => void;
    h.passLock.mockReturnValue(new Promise<void>((resolve) => { pass = resolve; }));
    const { app } = await import("../index");
    await new Promise((resolve) => setTimeout(resolve, 20));
    nothingHasStarted();

    pass();
    expect(await app).not.toBeNull();
    expect(h.setupProviders).toHaveBeenCalledOnce();
  });

  it("does not go on when the lock fails, and says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.passLock.mockRejectedValue(new Error("no vault"));
    const { app } = await import("../index");
    expect(await app).toBeNull();
    nothingHasStarted();
    const { bootStatus } = await import("@/app/model/boot-status");
    expect(bootStatus.state.value).toBe("error");
  });
});
