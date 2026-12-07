import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const main = fileURLToPath(new URL("../../../../electron/main.cjs", import.meta.url));
const requireMain = createRequire(main);
const entry = "app://chat/index.html";
const screens = [{ name: "Screen 1", id: "screen:1:0" }, { name: "Screen 2", id: "screen:2:0" }];

// Boot the real main process against inert OS adapters so the suite exercises
// the handlers registered on the window's Electron session.
async function setup(devUrl?: string, packaged = !devUrl, platform = "linux") {
  const url = (!packaged && devUrl) || entry;
  const frame = { url, detached: false };
  const session = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
  };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: frame, getURL: () => frame.url, session, isDestroyed: () => false,
    setWindowOpenHandler: vi.fn(), openDevTools: vi.fn(),
  });
  const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false, loadURL: vi.fn(),
    isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() });
  const getSources = vi.fn(async () => screens);
  const showMessageBox = vi.fn(async () => ({ response: 2 }));
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    setLoginItemSettings: vi.fn(), getLocale: () => "en-US", isPackaged: packaged, focus: vi.fn(),
  });
  const ipc = new EventEmitter();
  const modules: Record<string, unknown> = {
    electron: {
      app, BrowserWindow: function () { return win; },
      protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
      ipcMain: Object.assign(ipc, { handle: vi.fn() }), desktopCapturer: { getSources },
      dialog: { showMessageBox },
    },
    "electron-squirrel-startup": false,
    "./desktop-settings.cjs": { loadDesktopSettings: () => ({}) },
    "./deep-links.cjs": { extractDeepLinkFromArgv: vi.fn(), registerProtocolClient: vi.fn() },
    "./tor/index.cjs": { initTor: () => ({ torControl: { onAny: vi.fn() } }) },
    "./tray.cjs": {}, "./auto-updater.cjs": {},
    "./smoke-env.cjs": { isElectronSmokeMode: () => true, resolveTorModeForBoot: vi.fn() },
  };
  runInNewContext(readFileSync(main, "utf8"), {
    require: (id: string) => Object.hasOwn(modules, id) ? modules[id] : requireMain(id),
    process: { argv: [], env: { VITE_DEV_SERVER_URL: devUrl }, platform },
    __dirname: dirname(main), console, URL,
  }, { filename: main });
  await Promise.resolve();
  const [handler, options] = session.setDisplayMediaRequestHandler.mock.calls[0];
  const [permission] = session.setPermissionRequestHandler.mock.calls[0];
  const origin = url === entry ? "app://chat" : new URL(url).origin;
  const request = { frame, securityOrigin: origin, userGesture: true, videoRequested: true };
  const invokeCapture = (patch: object, callback: (streams: { video?: unknown } | null) => void) =>
    handler({ ...request, ...patch }, callback);
  const capture = (patch = {}) => new Promise(resolve => invokeCapture(patch, resolve));
  const allowed = (kind: string, patch = {}, sender = webContents, phase = "request", checkedOrigin = origin) => {
    const details = { isMainFrame: true, requestingUrl: url, securityOrigin: origin, ...patch };
    if (phase === "check") {
      return session.setPermissionCheckHandler.mock.calls[0]?.[0](sender, kind, checkedOrigin, details);
    }
    const answer = vi.fn();
    permission(sender, kind, answer, details);
    return answer.mock.calls[0][0];
  };
  return { app, ipc, win, frame, capture, invokeCapture, allowed, options, getSources, showMessageBox, webContents };
}

describe("Electron call screen sharing", () => {
  it("uses the system picker when available, otherwise shares the screen chosen in a parented dialog", async () => {
    const { capture, win, options, showMessageBox } = await setup();
    expect(options.useSystemPicker).toBe(true);
    expect(await capture()).toEqual({ video: screens[1] });
    expect(showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({
      buttons: ["Cancel", "Screen 1", "Screen 2"], defaultId: 0, cancelId: 0,
    }));
  });

  it("denies dismissal, empty sources and picker errors", async () => {
    const { capture, showMessageBox, getSources } = await setup();
    showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await capture()).toBeNull();
    getSources.mockResolvedValueOnce([]);
    expect(await capture()).toBeNull();
    getSources.mockRejectedValueOnce(new Error("unavailable"));
    expect(await capture()).toBeNull();
    showMessageBox.mockRejectedValueOnce(new Error("closed"));
    expect(await capture()).toBeNull();
  });

  it("cancels the native video request once without rejecting the main process handler", async () => {
    const { invokeCapture, showMessageBox } = await setup();
    showMessageBox.mockResolvedValueOnce({ response: 0 });
    const nativeCallback = vi.fn((streams: { video?: unknown } | null) => {
      if (streams !== null && !streams.video) {
        throw new TypeError("Video was requested, but no video stream was provided");
      }
    });
    await expect(invokeCapture({}, nativeCallback)).resolves.toBeUndefined();
    expect(nativeCallback).toHaveBeenCalledTimes(1);
    expect(nativeCallback).toHaveBeenCalledWith(null);
  });

  it("only opens the fallback from the app's active main frame and a user gesture", async () => {
    const { capture, frame, getSources } = await setup();
    for (const patch of [
      { frame: null }, { frame: { ...frame } }, { securityOrigin: "app://other" },
      { userGesture: false }, { videoRequested: false },
    ]) expect(await capture(patch)).toBeNull();
    expect(getSources).not.toHaveBeenCalled();
  });

  it("drops consent if the window navigates and rejects a second outstanding request", async () => {
    const { capture, frame, showMessageBox } = await setup();
    let choose!: (answer: { response: number }) => void;
    showMessageBox.mockImplementationOnce(() => new Promise(resolve => { choose = resolve; }));
    const first = capture();
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalled());
    expect(await capture()).toBeNull();
    frame.url = "https://example.invalid/";
    choose({ response: 1 });
    expect(await first).toBeNull();
  });

  it("drops a dialog response after a reload of the same app URL", async () => {
    const { capture, showMessageBox, webContents } = await setup();
    showMessageBox.mockImplementationOnce(async () => {
      webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      return { response: 1 };
    });
    expect(await capture()).toBeNull();
  });

  it("uses the bundled renderer in a packaged app even when a dev URL is present", async () => {
    const { win, capture, allowed } = await setup("http://localhost:5173", true);
    expect(win.loadURL).toHaveBeenCalledWith(entry);
    expect(allowed("media")).toBe(true);
    expect(await capture({ securityOrigin: "http://localhost:5173" })).toBeNull();
  });

  it.each([undefined, "http://localhost:5173"])("limits capture permission to the window and origin (%s)", async devUrl => {
    const { allowed, frame, webContents } = await setup(devUrl);
    for (const phase of ["request", "check"]) {
      for (const kind of ["display-capture", "media", "notifications"]) {
        expect(allowed(kind, {}, webContents, phase)).toBe(true);
        expect(allowed(kind, { isMainFrame: false }, webContents, phase)).toBe(false);
        expect(allowed(kind, { requestingUrl: "https://example.invalid" }, webContents, phase)).toBe(false);
        expect(allowed(kind, { securityOrigin: "null" }, webContents, phase)).toBe(false);
        expect(allowed(kind, {}, Object.assign(new EventEmitter(), webContents), phase)).toBe(false);
      }
    }
    expect(allowed("media", {}, webContents, "check", "https://example.invalid")).toBe(false);
    frame.url = "https://example.invalid";
    expect(allowed("display-capture")).toBe(false);
  });
});

describe("Electron incoming call activation", () => {
  it.each([
    ["darwin", "incoming-call", true],
    ["darwin", undefined, false],
    ["darwin", { steal: true }, false],
    ["win32", "incoming-call", false],
    ["linux", "incoming-call", false],
  ] as const)("platform %s, reason %j", async (platform, reason, activate) => {
    const { app, ipc, win, webContents, frame } = await setup(undefined, true, platform);
    frame.url += "#/chat/room";
    ipc.emit("win:show", { sender: webContents, senderFrame: frame }, reason);
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(app.focus).toHaveBeenCalledTimes(activate ? 1 : 0);
    if (activate) expect(app.focus).toHaveBeenCalledWith({ steal: true });
  });

  it("only lets the application's main document request macOS activation", async () => {
    const { app, ipc, webContents, frame } = await setup(undefined, true, "darwin");
    const show = (sender: unknown, senderFrame: unknown) =>
      ipc.emit("win:show", { sender, senderFrame }, "incoming-call");
    show({}, frame);
    show(webContents, { ...frame });
    frame.url = "https://example.org/";
    show(webContents, frame);
    expect(app.focus).not.toHaveBeenCalled();
  });

  it("passes the call reason across the isolated preload bridge", () => {
    const exposed = vi.fn();
    const send = vi.fn();
    runInNewContext(readFileSync(new URL("../../../../electron/preload.cjs", import.meta.url), "utf8"), {
      require: () => ({ contextBridge: { exposeInMainWorld: exposed }, ipcRenderer: { send } }),
      process: { platform: "darwin" },
    });
    const api = exposed.mock.calls.find(([key]) => key === "electronAPI")![1];
    api.show("incoming-call");
    api.show();
    api.show({ steal: true });
    expect(send.mock.calls).toEqual([["win:show", "incoming-call"], ["win:show"], ["win:show"]]);
  });
});
