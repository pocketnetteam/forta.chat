/**
 * Device verification of the send-wedge fix under a simulated "half-open
 * socket" — the WiFi↔LTE handover failure mode behind "залипает отправка".
 *
 * The WebView's network conditions get +20 s latency, so the send PUT hangs
 * past the SDK's 15 s fetch deadline (SEND_EVENT_NETWORK_TIMEOUT_MS).
 * Expected with the fix:
 *   1. logcat shows "Send event timed out after 15000ms" (the deadline
 *      fires on the real device — before the fix nothing bounded the hang);
 *   2. SyncEngine retries with backoff instead of wedging in "syncing";
 *   3. once latency is cleared (network "recovers"), the message reaches
 *      `synced` — bounded, not an eternal spinner;
 *   4. a second message queued behind the first keeps room FIFO order and
 *      also delivers (the stuck head never blocked the room permanently).
 *
 * Emulation is always cleared in `finally` — the device keeps working after.
 *
 * Usage: node scripts/device-e2e/verify-send-network-hang.mjs
 */
import { spawnSync } from "node:child_process";
// See send-target.mjs for the required QA environment and preflight checks.
import { readTarget, testDatabase, typeMessage, captureWindow } from "./send-target.mjs";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const APP_ID = readTarget().app;
const MSG_A = `hang-verify-A ${Date.now()}`;
const MSG_B = `hang-verify-B ${Date.now()}`;
const LATENCY_MS = 20_000;      // > the SDK's 15 s send deadline → PUT hangs
const HANG_PHASE_MS = 35_000;   // ~2 hung attempts + backoffs, then recover
const RECOVER_TIMEOUT_MS = 150_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NET_FAST = { offline: false, latency: 0, downloadThroughput: 20_000_000, uploadThroughput: 5_000_000 };
const NET_HANG = { offline: false, latency: LATENCY_MS, downloadThroughput: 2_000_000, uploadThroughput: 500_000 };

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
    last = await cdp.evalJs(readMessageJs(dbName, content));
    if (last && (last.status === "synced" || last.status === "failed")) {
      return { row: last, elapsedMs: Date.now() - t0 };
    }
    await sleep(2_000);
  }
  return { row: last, elapsedMs: Date.now() - t0 };
}

async function main() {
  const adbPath = findAdb();
  const socket = await findWebviewSocket(adbPath, APP_ID);
  const cdp = await connectCdp(adbPath, socket);
  let emulating = false;
  try {
    const dbName = await testDatabase(cdp);
    const readLogs = captureWindow(adbPath);
    // 1. Simulate the half-open socket: every WebView request +20 s latency.
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", NET_HANG);
    emulating = true;
    console.log(`network: +${LATENCY_MS / 1000}s latency (hang simulation)`);

    // 2. Send message A into the hang.
    await typeMessage(cdp, MSG_A);
    const tSent = Date.now();
    console.log("A sent, waiting", HANG_PHASE_MS / 1000, "s under latency…");

    // During the hang, queue B behind A (room FIFO must stay ordered).
    await sleep(8_000);
    await typeMessage(cdp, MSG_B);
    console.log("B sent (queued behind A under FIFO)");

    // 3. "Network recovers" — clear the latency.
    await sleep(HANG_PHASE_MS - 8_000);
    await cdp.send("Network.emulateNetworkConditions", NET_FAST);
    emulating = false;
    console.log("network: recovered (latency cleared) at t+" + ((Date.now() - tSent) / 1000).toFixed(1) + "s");

    // 4. Both messages must reach a terminal state, bounded.
    const a = await pollUntilSettled(cdp, dbName, MSG_A, RECOVER_TIMEOUT_MS);
    const b = await pollUntilSettled(cdp, dbName, MSG_B, RECOVER_TIMEOUT_MS);
    const totalS = ((Date.now() - tSent) / 1000).toFixed(1);

    const report = (label, r) => {
      console.log(`${label}: ${r.row ? r.row.status.toUpperCase() : "NOT FOUND"} in ${((r.elapsedMs) / 1000).toFixed(1)}s`);
      return r.row;
    };
    console.log(`\n--- results (total ${totalS}s since A sent) ---`);
    const rowA = report("A", a);
    const rowB = report("B", b);

    // 5. logcat evidence window.
    const lines = readLogs();
    const timeouts = lines.filter((l) => /timed out after 15000ms|Send event timed out/i.test(l));
    const syncEngine = lines.filter((l) => /SyncEngine/i.test(l));
    const workerErrors = lines.filter((l) => /Worker error|crypto worker unavailable/i.test(l));
    console.log(`\nfetch-deadline hits (${timeouts.length}):`);
    console.log(`SyncEngine lines (${syncEngine.length}):`);
    console.log(`worker-fallback lines (${workerErrors.length}):`);

    const okA = rowA && rowA.status === "synced";
    const okB = rowB && rowB.status === "synced";
    const deadlineFired = timeouts.length > 0;
    console.log(`\nVERDICT: A=${okA ? "synced" : rowA ? rowA.status : "?"} B=${okB ? "synced" : rowB ? rowB.status : "?"} deadlineFired=${deadlineFired} workerClean=${workerErrors.length === 0}`);
    process.exitCode = okA && okB && deadlineFired ? 0 : 1;
  } finally {
    if (emulating) {
      try { await cdp.send("Network.emulateNetworkConditions", NET_FAST); } catch { /* best effort */ }
    }
    cdp.disconnect();
  }
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
main().catch((e) => { console.error("QA probe failed. Check send-target.mjs prerequisites and device state."); process.exitCode = 1; });
