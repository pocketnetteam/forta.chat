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
 *   1. open the configured QA room, send message A;
 *   2. ~5 s later (A in flight) `svc wifi disable`, hold offline 40 s
 *      (airplane-mode equivalent on a SIM-less device), `svc wifi enable`;
 *   3. A must reach a TERMINAL state bounded — `synced`, or a red retry
 *      (`failed`) — never "sending" for > ~3 min after recovery (the SDK's
 *      15 s send deadline + SyncEngine backoff must fire);
 *   4. message B sent after recovery must sync too — the room FIFO was not
 *      wedged by A's dead socket.
 *
 * Requires USB debugging over a cable. Wi-Fi must be on at startup.
 *
 * Usage: node scripts/device-e2e/verify-send-radio-drop.mjs [offlineSeconds]
 */
import { spawnSync } from "node:child_process";
// See send-target.mjs for the required QA environment and preflight checks.
import { readTarget, testDatabase, typeMessage, captureWindow, check } from "./send-target.mjs";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const OFFLINE_SECONDS = Number(process.argv[2] || 40);
const APP_ID = readTarget().app;
const MSG_A = `radio-drop-A ${Date.now()}`;
const MSG_B = `radio-drop-B ${Date.now()}`;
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
      const socket = await timed(findWebviewSocket(adbPath, APP_ID), 15_000, "findWebviewSocket");
      return await timed(connectCdp(adbPath, socket), 20_000, `connectCdp (attempt ${i})`);
    } catch (e) {
      lastErr = e;
      console.log(`  connect attempt ${i}/${attempts} failed: CDP unavailable`);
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
              if (v && v.roomId === ${JSON.stringify(readTarget().room)} && v.content === ${JSON.stringify(content)}) {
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
      console.log(`  poll error (CDP unavailable) — retrying`);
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
  if (keyguardShowing(adbPath)) {
    throw new Error(
      "device is LOCKED (keyguard showing) — the app would be frozen/killed as a cached " +
      "background process and CDP would hang. Unlock the screen and keep it awake, then re-run.",
    );
  }
  if (wifiState(adbPath).toLowerCase() !== "enabled") {
    throw new Error(`Wi-Fi is not enabled before the run (state: ${wifiState(adbPath)}) — refusing to test a radio drop`);
  }
  console.log("[radio-drop] locating webview socket and connecting CDP…");
  const raw = await connectWithRetry(adbPath);
  const cdp = harden(raw);
  if (sh(adbPath, ["get-devpath"]).stdout?.trim().startsWith("usb:") !== true) {
    await cdp.disconnect();
    throw new Error("Radio drop requires USB ADB");
  }
  let radioDown = false;
  const restore = () => {
    if (radioDown && adb(adbPath, "svc wifi enable").status !== 0) {
      console.error("Wi-Fi restoration failed. Check the QA device.");
      process.exitCode = 1;
    }
  };
  const interrupt = () => { restore(); process.exit(1); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const dbName = await testDatabase(cdp);
    const readLogs = captureWindow(adbPath);
    // 1. Send A, then kill the real radio while it is in flight.
    console.log("[radio-drop] sending A…");
    await typeMessage(cdp, MSG_A);
    const tSent = Date.now();
    console.log("A sent — dropping Wi-Fi radio in", DROP_DELAY_MS / 1000, "s…");
    await sleep(DROP_DELAY_MS);
    if (!await check(cdp)) throw new Error("QA target changed");
    radioDown = true;
    if (adb(adbPath, "svc wifi disable").status !== 0) throw new Error("Cannot disable Wi-Fi");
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
    if (wifiState(adbPath).toLowerCase() !== "enabled") throw new Error("Wi-Fi did not recover");
    radioDown = false;
    const tRecovered = Date.now();
    console.log("wifi:", wifiState(adbPath), `— recovered at t+${((tRecovered - tSent) / 1000).toFixed(1)}s`);
    // Give the WebView a moment to re-associate and resume /sync.
    await sleep(8_000);

    // 3. A must be terminal and bounded: synced, or a red retry — never stuck.
    const a = await pollUntilSettled(cdp, dbName, MSG_A, A_TIMEOUT_MS);
    const aS = ((Date.now() - tSent) / 1000).toFixed(1);
    console.log(`A (radio dropped mid-send): ${a.row ? a.row.status.toUpperCase() : "NOT FOUND"} at t+${aS}s`);

    // 4. B after recovery — the room FIFO must not be wedged by A.
    await typeMessage(cdp, MSG_B);
    const b = await pollUntilSettled(cdp, dbName, MSG_B, B_TIMEOUT_MS);
    const bS = ((Date.now() - tRecovered) / 1000).toFixed(1);
    console.log(`B (after recovery): ${b.row ? b.row.status.toUpperCase() : "NOT FOUND"} in ${bS}s`);

    // 5. logcat evidence: the bounded send deadline + SyncEngine retries.
    const lines = readLogs();
    const deadlines = lines.filter((l) => /Send event timed out after \d+ms/i.test(l));
    const syncEngine = lines.filter((l) => /SyncEngine|\[matrix\] Sync error|sync error — backoff/i.test(l));
    console.log(`\nsend-deadline hits (${deadlines.length}):`);
    console.log(`sync-retry lines (${syncEngine.length}):`);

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
    restore();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    cdp.disconnect();
  }
}


// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
// BUT a timed-out CDP call can leave a pending fetch/WebSocket that keeps the
// event loop alive forever (observed 20.12.2026: the process sat idle 9 min
// after printing ERR) — so force-exit 1 s after the error, once stdout has
// had time to flush.
main().catch((e) => {
  console.error("QA probe failed. Check send-target.mjs prerequisites and device state.");
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 1_000);
});
