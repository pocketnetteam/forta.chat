import { execFileSync } from "node:child_process";
// Device send probes are destructive. Use an isolated QA package, unlock the
// test device, open the exact room and keep the screen on throughout the run.
export function readTarget(env = process.env) {
  const { ANDROID_SERIAL: serial, FORTA_QA_ACCOUNT: account,
    FORTA_QA_ROOM: room, FORTA_QA_PACKAGE: app } = env;
  if (!serial?.trim() || !/^[1-9A-HJ-NP-Za-km-z]{26,35}$/.test(account ?? "")
      || !/^![^\s:]+:[^\s]+$/.test(room ?? "") || !/^com\.forta\.chat\.qa[\w]*$/.test(app ?? "")) {
    throw new Error("Set ANDROID_SERIAL, FORTA_QA_PACKAGE (com.forta.chat.qa*), FORTA_QA_ACCOUNT (address) and FORTA_QA_ROOM (Matrix ID).");
  }
  return { app, account, room };
}

export function targetMatches(target, state) {
  return state.live === false && target.account === state.account && target.account === state.session
    && target.room === state.room && target.room === state.displayedRoom;
}

// Evaluate the guard in the same JS turn as each mutation, including the
// final click. A successful preflight alone cannot protect against navigation.
function inWebView(target, matches, action, text) {
  const stores = document.querySelector("#app")?.__vue_app__?.config.globalProperties.$pinia._s;
  const chat = stores?.get("chat");
  if (location.hostname !== "localhost" || !matches(target, {
    account: stores?.get("auth")?.address,
    session: JSON.parse(localStorage.getItem("forta-chat:activeAccount")),
    room: chat?.activeRoomId,
    displayedRoom: chat?.activeRoom?.id,
    live: stores?.get("call")?.hasLiveCall,
  })) throw new Error("Unexpected QA target");
  if (action === "check") return true;
  const editors = document.querySelectorAll('textarea[data-testid="message-input"]');
  const input = editors[0];
  if (editors.length !== 1 || !input.offsetParent || input.disabled) throw new Error("No unique composer");
  if (action === "type") {
    if (input.value) throw new Error("Refusing to overwrite a draft");
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  if (action !== "send" || input.value !== text) throw new Error("Composer changed");
  const buttons = document.querySelectorAll('[data-testid="send-button"]');
  if (buttons.length !== 1 || buttons[0].disabled || !buttons[0].offsetParent) return false;
  buttons[0].click();
  return true;
}

export function check(cdp, action = "check", text = "") {
  const target = JSON.stringify(readTarget());
  return cdp.evalJs(`(${inWebView})(${target}, ${targetMatches}, ${JSON.stringify(action)}, ${JSON.stringify(text)})`);
}

export async function testDatabase(cdp) {
  if (!await check(cdp)) throw new Error("Invalid QA target");
  const name = "bastyon-chat-" + readTarget().account;
  const exists = await cdp.evalJs(`indexedDB.databases().then(dbs => dbs.some(d => d.name === ${JSON.stringify(name)}))`);
  if (!exists) throw new Error("QA database not found");
  return name;
}

export async function typeMessage(cdp, text) {
  if (!await check(cdp, "type", text)) throw new Error("Missing QA composer");
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 600));
    if (await check(cdp, "send", text)) return;
  }
  throw new Error("Send button unavailable");
}


// Restrict evidence to the tested process and window. Never clear device logs
// or print their contents. Callers report aggregate counts only.
export function captureWindow(adbPath) {
  const adb = (...args) => execFileSync(adbPath, args, {
    encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024, stdio: "pipe",
  }).trim();
  const start = adb("shell", "date", "+%s") + ".000";
  return () => {
    const pid = adb("shell", "pidof", readTarget().app);
    if (!/^\d+$/.test(pid)) throw new Error("No unique QA process");
    return adb("logcat", "--pid=" + pid, "-d", "-T", start).split(/\r?\n/);
  };
}
