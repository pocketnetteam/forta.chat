/**
 * Device verification of the send-wedge fix under a REAL radio drop — the
 * closest feasible stand-in for the Wi‑Fi↔LTE handover (manual-verification
 * step 2 / send-wedge-fix-report §6): the P80 test device has no SIM
 * (gsm.sim.state=ABSENT), so a genuine Wi‑Fi↔LTE handover cannot run here.
 * Instead of CDP latency emulation (verify-send-network-hang.mjs), this
 * script kills the actual radio module mid-send via `svc wifi disable` —
 * the WebView's in-flight TCP connections die for real, exactly like during
 * a handover / tunnel loss.
 *
 * Flow:
 *   1. open the maxtest chat, send message A;
 *   2. ~5 s later (A in flight) `svc wifi disable`, hold offline 40 s
 *      (airplane-mode equivalent on a SIM-less device), `svc wifi enable`;
 *   3. A must reach a TERMINAL state bounded — `synced`, or a red retry
 *      (`failed`) — never "sending" for > ~3 min after recovery (the SDK's
 *      15 s send deadline + SyncEngine backoff must fire);
 *   4. message B sent after recovery must sync too — the room FIFO was not
 *      wedged by A's dead socket.
 *
 * `finally` always re-enables Wi-Fi and restores `stayon`, so the device is
 * left online.
 *
 * Usage: node scripts/device-e2e/verify-send-radio-drop.mjs [offlineSeconds]
 */
import { spawnSync } from "node:child_process";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const OFFLINE_SECONDS = Number(process.argv[2] || 40);
const MSG_A = `radio-drop-A ${Date.now()}`;
const MSG_B = `radio-drop-B ${Date.now()}`;
const CHAT_NAME = "maxtest";
const DROP_DELAY_MS = 5_000;      // drop the radio while A is in flight
const A_TIMEOUT_MS = 240_000;     // ≤ ~3 min after recovery: terminal or fail
const B_TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sh(adbPath, args) {
  return spawnSync(adbPath, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 20_000 });
}
function adb(adbPath, cmd) {
  return sh(adbPath, ["shell", cmd]);
}

/** Every await gets a deadline: a hang must surface as a labelled TIMEOUT,
 *  not as a script that sits silently (same convention as verify-send-worker-death.mjs). */
function timed(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`TIMEOUT after ${ms}ms: ${label}`)), ms); }),
  ]);
}

/** Wraps a CDP session so every evalJs/send gets a deadline by default. */
function harden(cdp, evalMs = 45_000, sendMs = 30_000) {
  const wrapped = {
    send: (method, params) => timed(cdp.send(method, params), sendMs, `cdp.send(${method})`),
    evalJs: (expr) => timed(cdp.evalJs(expr), evalMs, `cdp.evalJs(${String(expr).slice(0, 60).replace(/\s+/g, " ")}…)`),
    route: () => wrapped.evalJs("location.hash"),
    disconnect: () => cdp.disconnect(),
  };
  return wrapped;
}

/** The devtools socket can be listed in /proc/net/unix before the WebView's
 *  HTTP/WS server accepts connections (right after a cold start) — one
 *  connectCdp then hangs until its deadline. Retry a few times instead. */
async function connectWithRetry(adbPath, attempts = 4, delayMs = 5_000) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const socket = await timed(findWebviewSocket(adbPath, "com.forta.chat"), 15_000, "findWebviewSocket");
      return await timed(connectCdp(adbPath, socket), 20_000, `connectCdp (attempt ${i})`);
    } catch (e) {
      lastErr = e;
      console.log(`  connect attempt ${i}/${attempts} failed: ${e.message}`);
      if (i < attempts) await sleep(delayMs);
    }
  }
  throw lastErr;
}

function wifiState(adbPath) {
  const out = adb(adbPath, "dumpsys wifi");
  const m = (out.stdout || "").match(/Wi-Fi is (\w+)/);
  return m ? m[1] : "?";
}

/** True while the keyguard covers the screen — a locked device freezes/kills
 *  the app as a cached background process (see verify-send-worker-death.mjs).
 *  Fail fast with a clear message instead of hanging on CDP. */
function keyguardShowing(adbPath) {
  const out = adb(adbPath, "dumpsys window");
  return /mDreamingLockscreen=true/.test(out.stdout || "");
}

async function chatOpenState(cdp) {
  return cdp.evalJs(`
    (function(){
      var textareaVisible = Array.prototype.some.call(document.querySelectorAll('textarea'), function(el){ return el.offsetParent !== null; });
      var headerHit = false;
      var all = document.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if ((el.textContent || '').trim() !== ${JSON.stringify(CHAT_NAME)}) continue;
        var r = el.getBoundingClientRect();
        if (el.offsetParent !== null && r.top >= 0 && r.top < 160 && r.height > 0) { headerHit = true; break; }
      }
      return { textareaVisible: textareaVisible, headerHit: headerHit };
    })()
  `);
}

async function openChatFromList(cdp) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const clicked = await cdp.evalJs(`
      (function(){
        var name = ${JSON.stringify(CHAT_NAME)};
        var all = document.querySelectorAll('button');
        for (var i = 0; i < all.length; i++) {
          var btn = all[i];
          if (btn.offsetParent === null) continue;
          var r = btn.getBoundingClientRect();
          if (r.top < 0 || r.bottom > window.innerHeight || r.top < 160) continue;
          if ((btn.textContent || '').trim().indexOf(name) === -1) continue;
          btn.click();
          return true;
        }
        return false;
      })()
    `);
    if (clicked) return true;
    await cdp.evalJs(`
      (function(){
        var scroller = document.querySelector('.select-text');
        var el = scroller ? (scroller.closest('div[class*="overflow"]') || scroller.parentElement) : null;
        while (el && el !== document.body) {
          var st = getComputedStyle(el);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight) { el.scrollTop += 400; return true; }
          el = el.parentElement;
        }
        window.scrollBy(0, 400);
        return false;
      })()
    `);
    await sleep(700);
  }
  return false;
}

async function typeMessage(cdp, text) {
  const typed = await cdp.evalJs(`
    (function(){
      var tas = Array.prototype.filter.call(document.querySelectorAll('textarea'), function(el){ return el.offsetParent !== null; });
      if (!tas.length) return false;
      var ta = tas[tas.length - 1];
      var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
  `);
  if (!typed) throw new Error("composer textarea not found");
  await sleep(600);
  let state = "NO_BUTTON";
  for (let i = 0; i < 4; i++) {
    state = await cdp.evalJs(
      "(function(){ var b = document.querySelector('[data-testid=\"send-button\"]'); if (!b) return 'NO_BUTTON'; if (b.disabled) return 'DISABLED'; b.click(); return 'CLICKED'; })()",
    );
    if (state === "CLICKED") return;
    if (state === "NO_BUTTON") throw new Error("send button not rendered — composer empty?");
    await sleep(500);
  }
  throw new Error(`send button state: ${state}`);
}

function readMessageJs(dbName, content) {
  return `
    (function(){
      return new Promise(function(resolve, reject) {
        var openReq = indexedDB.open(${JSON.stringify(dbName)});
        openReq.onsuccess = function() {
          var db = openReq.result;
          try {
            var tx = db.transaction("messages", "readonly");
            var store = tx.objectStore("messages");
            var found = null;
            var scanned = 0;
            var cur = store.openCursor(null, "prev");
            cur.onsuccess = function(e) {
              var c = e.target.result;
              if (!c || scanned++ > 80) { db.close(); resolve(found); return; }
              var v = c.value;
              if (v && v.content === ${JSON.stringify(content)}) {
                found = {
                  status: v.status, clientId: v.clientId, roomId: v.roomId,
                  eventId: v.eventId || null, sendError: v.sendError || null
                };
                db.close(); resolve(found); return;
              }
              c.continue();
            };
            cur.onerror = function(e) { db.close(); reject(new Error("cursor: " + e.target.error)); };
          } catch (err) { db.close(); reject(err); }
        };
        openReq.onerror = function() { reject(new Error("open: " + openReq.error)); };
      });
    })()
  `;
}

async function pollUntilSettled(cdp, dbName, content, timeoutMs) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await cdp.evalJs(readMessageJs(dbName, content));
    } catch (e) {
      console.log(`  poll error (${e.message}) — retrying`);
    }
    if (last && (last.status === "synced" || last.status === "failed")) {
      return { row: last, elapsedMs: Date.now() - t0 };
    }
    await sleep(2_000);
  }
  return { row: last, elapsedMs: Date.now() - t0 };
}

async function main() {
  const adbPath = findAdb();
  console.log("[radio-drop] waking device, keeping screen on…");
  adb(adbPath, "input keyevent KEYCODE_WAKEUP");
  adb(adbPath, "svc power stayon true");
  if (keyguardShowing(adbPath)) {
    throw new Error(
      "device is LOCKED (keyguard showing) — the app would be frozen/killed as a cached " +
      "background process and CDP would hang. Unlock the screen and keep it awake, then re-run.",
    );
  }
  const wifiBefore = wifiState(adbPath);
  if (wifiBefore.toLowerCase() !== "enabled") {
    adb(adbPath, "svc wifi enable");
    await sleep(5_000);
  }
  if (wifiState(adbPath).toLowerCase() !== "enabled") {
    throw new Error(`Wi-Fi is not enabled before the run (state: ${wifiState(adbPath)}) — refusing to test a radio drop`);
  }
  logcatClear(adbPath);
  console.log("[radio-drop] locating webview socket and connecting CDP…");
  const raw = await connectWithRetry(adbPath);
  const cdp = harden(raw);
  let radioDown = false;
  try {
    console.log("[radio-drop] reading db name…");
    const dbName = await cdp.evalJs(
      "indexedDB.databases().then(function(dbs){ var m = dbs.find(function(d){ return d.name && d.name.indexOf('bastyon-chat-') === 0; }); return m ? m.name : null; })",
    );
    if (!dbName) throw new Error("bastyon-chat-* IndexedDB not found — is the app logged in?");
    console.log("db:", dbName, "| wifi:", wifiBefore);

    let state = await chatOpenState(cdp);
    if (!(state.textareaVisible && state.headerHit)) {
      const opened = await openChatFromList(cdp);
      if (!opened) throw new Error(`could not open the "${CHAT_NAME}" chat`);
      await sleep(2_000);
      state = await chatOpenState(cdp);
      if (!(state.textareaVisible && state.headerHit)) throw new Error(`chat not open: ${JSON.stringify(state)}`);
    }
    console.log("chat open, route:", await cdp.route());

    // 1. Send A, then kill the real radio while it is in flight.
    console.log("[radio-drop] sending A…");
    await typeMessage(cdp, MSG_A);
    const tSent = Date.now();
    console.log("A sent — dropping Wi-Fi radio in", DROP_DELAY_MS / 1000, "s…");
    await sleep(DROP_DELAY_MS);
    adb(adbPath, "svc wifi disable");
    radioDown = true;
    await sleep(3_000);
    console.log("radio state after disable:", wifiState(adbPath), `(t+${((Date.now() - tSent) / 1000).toFixed(1)}s)`);

    // 2. Hold offline (airplane-mode equivalent), then bring the radio back.
    await sleep(OFFLINE_SECONDS * 1000 - 3_000);
    adb(adbPath, "svc wifi enable");
    console.log("radio re-enable requested, waiting for Wi-Fi…");
    for (let i = 0; i < 30; i++) {
      const s = wifiState(adbPath);
      if (/enabled/i.test(s)) break;
      await sleep(1_000);
    }
    radioDown = false;
    const tRecovered = Date.now();
    console.log("wifi:", wifiState(adbPath), `— recovered at t+${((tRecovered - tSent) / 1000).toFixed(1)}s`);
    // Give the WebView a moment to re-associate and resume /sync.
    await sleep(8_000);

    // 3. A must be terminal and bounded: synced, or a red retry — never stuck.
    const a = await pollUntilSettled(cdp, dbName, MSG_A, A_TIMEOUT_MS);
    const aS = ((Date.now() - tSent) / 1000).toFixed(1);
    console.log(`A (radio dropped mid-send): ${a.row ? a.row.status.toUpperCase() : "NOT FOUND"} at t+${aS}s ${a.row ? JSON.stringify(a.row) : ""}`);

    // 4. B after recovery — the room FIFO must not be wedged by A.
    await typeMessage(cdp, MSG_B);
    const b = await pollUntilSettled(cdp, dbName, MSG_B, B_TIMEOUT_MS);
    const bS = ((Date.now() - tRecovered) / 1000).toFixed(1);
    console.log(`B (after recovery): ${b.row ? b.row.status.toUpperCase() : "NOT FOUND"} in ${bS}s ${b.row ? JSON.stringify(b.row) : ""}`);

    // 5. logcat evidence: the bounded send deadline + SyncEngine retries.
    const dump = sh(adbPath, ["logcat", "-d", "-v", "time"]);
    const lines = (dump.stdout || "").split(/\r?\n/);
    const deadlines = lines.filter((l) => /Send event timed out after \d+ms/i.test(l));
    const syncEngine = lines.filter((l) => /SyncEngine|\[matrix\] Sync error|sync error — backoff/i.test(l));
    console.log(`\nsend-deadline hits (${deadlines.length}):`);
    for (const l of deadlines.slice(-8)) console.log(" ", l.trim().slice(0, 200));
    console.log(`sync-retry lines (${syncEngine.length}, last 12):`);
    for (const l of syncEngine.slice(-12)) console.log(" ", l.trim().slice(0, 220));

    const aTerminal = a.row && (a.row.status === "synced" || a.row.status === "failed");
    const bOk = b.row && b.row.status === "synced";
    console.log(
      `\nVERDICT: A=${a.row ? a.row.status : "?"} (terminal=${aTerminal}, t+${aS}s) ` +
      `B=${b.row ? b.row.status : "?"}`,
    );
    // A synced = ideal; A failed with retry = also acceptable per the manual
    // spec ("либо доходит, либо красный retry"), B must deliver. A stuck
    // "sending" = FAIL. NOTE: the 15 s send deadline is NOT expected here —
    // a real radio drop fails the in-flight fetch fast (the connection dies),
    // so SyncEngine retries on the next backoff tick instead. The deadline
    // covers the half-open-socket hang — see verify-send-network-hang.mjs.
    console.log(`  (send-deadline hits: ${deadlines.length} — on a real radio drop a fast fetch failure is normal; 0 is not a failure)`);
    process.exitCode = aTerminal && bOk ? 0 : 1;
  } finally {
    if (radioDown) {
      try { adb(adbPath, "svc wifi enable"); } catch { /* best effort */ }
    }
    adb(adbPath, "svc power stayon false");
    cdp.disconnect();
  }
}

function logcatClear(adbPath) {
  sh(adbPath, ["logcat", "-c"]);
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
// BUT a timed-out CDP call can leave a pending fetch/WebSocket that keeps the
// event loop alive forever (observed 20.12.2026: the process sat idle 9 min
// after printing ERR) — so force-exit 1 s after the error, once stdout has
// had time to flush.
main().catch((e) => {
  console.error("ERR", e);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 1_000);
});
