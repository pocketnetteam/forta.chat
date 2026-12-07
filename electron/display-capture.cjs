const CALL_WINDOW_PERMISSIONS = new Set(["media", "display-capture", "notifications"]);

function captureOrigin(value) {
  try {
    const url = new URL(value);
    if (!["app:", "http:", "https:"].includes(url.protocol) || !url.host || url.username || url.password) return null;
    // Node's URL.origin is "null" even for Electron's privileged app scheme.
    return url.protocol + "//" + url.host;
  } catch {
    return null;
  }
}

async function chooseScreen(win, desktopCapturer, dialog, locale, stillAllowed) {
  const screens = await desktopCapturer.getSources({
    types: ["screen"], thumbnailSize: { width: 0, height: 0 },
  });
  if (!screens.length || !stillAllowed()) return null;
  const russian = locale.startsWith("ru");
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    message: russian ? "Какой экран показать участникам звонка?" : "Which screen do you want to share in the call?",
    buttons: [russian ? "Отмена" : "Cancel", ...screens.map(screen => screen.name)],
    defaultId: 0, cancelId: 0, noLink: true,
  });
  const chosen = screens[response - 1];
  return chosen && stillAllowed() ? { video: chosen } : null;
}

function registerCallMediaPermissions(win, appUrl, { desktopCapturer, dialog, locale }) {
  const contents = win.webContents;
  const expected = captureOrigin(appUrl);
  const trusted = url => expected !== null && captureOrigin(url) === expected;
  const appIsOpen = () => !win.isDestroyed() && !contents.isDestroyed() && trusted(contents.getURL());
  let documentVersion = 0;
  let choosing = false;
  contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) documentVersion++;
  });

  const trustedRequest = (sender, details) => sender === contents && details?.isMainFrame === true &&
    appIsOpen() && trusted(details.requestingUrl) &&
    (details.securityOrigin === undefined || trusted(details.securityOrigin));

  // Electron also checks "media" before its OS display picker, which can run
  // without invoking the fallback handler below.
  contents.session.setPermissionCheckHandler((sender, permission, origin, details) => {
    if (CALL_WINDOW_PERMISSIONS.has(permission)) return trusted(origin) && trustedRequest(sender, details);
    // Preserve Electron 40's default check for unrelated permissions (including
    // normal asynchronous clipboard access). Actual requests remain deny-by-default.
    return permission !== "deprecated-sync-clipboard-read";
  });
  contents.session.setPermissionRequestHandler((sender, permission, callback, details) => {
    callback(CALL_WINDOW_PERMISSIONS.has(permission) && trustedRequest(sender, details));
  });

  contents.session.setDisplayMediaRequestHandler(async (request, callback) => {
    // Electron 40 cancels on null. An empty object is validated as a grant
    // and throws in the main process when the requested video is missing.
    if (choosing || !request.userGesture || !request.videoRequested) return callback(null);
    const version = documentVersion;
    const stillAllowed = () => version === documentVersion && appIsOpen() &&
      request.frame === contents.mainFrame && !request.frame.detached && trusted(request.securityOrigin);
    let streams = null;
    choosing = true;
    try {
      if (stillAllowed()) streams = await chooseScreen(win, desktopCapturer, dialog, locale, stillAllowed);
    } catch {
      // The window, frame or OS picker can disappear while the user is choosing.
    } finally {
      choosing = false;
    }
    callback(streams);
  }, { useSystemPicker: true });
}

module.exports = { registerCallMediaPermissions };
