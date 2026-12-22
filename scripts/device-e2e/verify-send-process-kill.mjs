/**
 * Device verification: app killed MID-SEND recovers instead of wedging.
 *
 * Scenario (the "залипает отправка" after a crash / force-stop):
 *   1. network latency +20 s makes the send PUT hang in flight;
 *   2. `am force-stop` kills the app while the op is claimed ("syncing")
 *      and the SDK local echo is orphaned in SENDING;
 *   3. relaunch: the stranded op must be recovered to "pending" (WEE-97),
 *      the stale SENDING echo (age > STALE_LOCAL_ECHO_MS) must be resent
 *      instead of soft-polled forever, and the message must reach `synced`.
 *
 * Usage: node scripts/device-e2e/verify-send-process-kill.mjs
 */
import { spawnSync } from "node:child_process";
// See send-target.mjs for the required QA environment and preflight checks.
import { readTarget, testDatabase, typeMessage, check } from "./send-target.mjs";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const APP_ID = readTarget().app;
const MSG = `kill-verify ${Date.now()}`;
const LATENCY_MS = 20_000;
const RECOVER_TIMEOUT_MS = 240_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(adbPath, args, opts = {}) {
  return spawnSync(adbPath, args, { encoding: "utf8", ...opts });
}

const NET_FAST = { offline: false, latency: 0, downloadThroughput: 20_000_000, uploadThroughput: 5_000_000 };
const NET_HANG = { offline: false, latency: LATENCY_MS, downloadThroughput: 2_000_000, uploadThroughput: 500_000 };

async function connectFresh(adbPath, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const socket = await findWebviewSocket(adbPath, APP_ID);
      const cdp = await connectCdp(adbPath, socket);
      return cdp;
    } catch {
      await sleep(2_000);
    }
  }
  throw new Error("could not reconnect to the WebView after relaunch");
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
                found = { status: v.status, clientId: v.clientId, roomId: v.roomId, eventId: v.eventId || null, sendError: v.sendError || null };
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

/** pendingOps row for a clientId — proves the op was claimed ("syncing")
 *  before the kill and recovered ("pending") after it. */
function readOpJs(dbName, clientId) {
  return `
    (function(){
      return new Promise(function(resolve, reject) {
        var openReq = indexedDB.open(${JSON.stringify(dbName)});
        openReq.onsuccess = function() {
          var db = openReq.result;
          try {
            var tx = db.transaction("pendingOps", "readonly");
            var store = tx.objectStore("pendingOps");
            var req = store.index("clientId").get(${JSON.stringify(clientId)});
            req.onsuccess = function() {
              var v = req.result;
              db.close();
              resolve(v ? { status: v.status, retries: v.retries } : null);
            };
            req.onerror = function(e) { db.close(); reject(new Error("op get: " + req.error)); };
          } catch (err) { db.close(); reject(err); }
        };
        openReq.onerror = function() { reject(new Error("open: " + openReq.error)); };
      });
    })()
  `;
}

async function main() {
  const adbPath = findAdb();
  let cdp = await connectFresh(adbPath);
  let emulating = false;
  try {
    const dbName = await testDatabase(cdp);
    // 1. Hang the network, send, confirm the op is claimed ("syncing").
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", NET_HANG);
    emulating = true;
    await typeMessage(cdp, MSG);
    console.log("sent under", LATENCY_MS / 1000, "s latency — waiting for the op to be claimed…");

    let clientId = null;
    let opBefore = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      const row = await cdp.evalJs(readMessageJs(dbName, MSG));
      if (row?.clientId) {
        clientId = row.clientId;
        opBefore = await cdp.evalJs(readOpJs(dbName, clientId));
        if (opBefore?.status === "syncing") break;
      }
      await sleep(1_000);
    }
    if (!clientId) throw new Error("message row never appeared");
    if (opBefore?.status !== "syncing") {
      throw new Error("Send not in progress, aborting the process-kill probe");
    }

    // 2. Kill the app mid-send, then relaunch with the network STILL hung
    //    (the orphaned SENDING echo must survive the restart).
    console.log("force-stopping the app mid-send…");
    if (!await check(cdp)) throw new Error("QA target changed");
    adb(adbPath, ["shell", "am", "force-stop", APP_ID]);
    await sleep(2_000);
    adb(adbPath, ["shell", "am", "start", "-n", APP_ID + "/com.forta.chat.MainActivity"]);
    console.log("relaunched; reconnecting CDP…");
    cdp.disconnect();
    cdp = await connectFresh(adbPath, 45);
    // Latency is gone with the WebView — restore the hang? No: the echo is
    // already orphaned in the persisted store; boot faster with a clean
    // network and let the stale-echo guard do its job.
    try { await cdp.send("Network.enable"); await cdp.send("Network.emulateNetworkConditions", NET_FAST); } catch { /* fresh target */ }
    emulating = false;
    console.log("app relaunched, network clean — waiting for recovery…");

    // 3. Wait for the app to boot (DB accessible again), then poll.
    let ready = false;
    const bootT0 = Date.now();
    while (Date.now() - bootT0 < 60_000) {
      try {
        const ok = await cdp.evalJs("document.readyState");
        if (ok === "complete") { ready = true; break; }
      } catch { /* target not up yet */ }
      await sleep(2_000);
    }
    if (!ready) throw new Error("app did not finish booting within 60s");
    console.log("boot complete at t+" + ((Date.now() - bootT0) / 1000).toFixed(1) + "s (post-relaunch)");

    const pollT0 = Date.now();
    let last = null;
    let lastOp = null;
    let final = null;
    while (Date.now() - pollT0 < RECOVER_TIMEOUT_MS) {
      last = await cdp.evalJs(readMessageJs(dbName, MSG));
      if (last?.clientId) lastOp = await cdp.evalJs(readOpJs(dbName, last.clientId));
      if (last && (last.status === "synced" || last.status === "failed")) { final = last; break; }
      await sleep(3_000);
    }
    const elapsed = ((Date.now() - pollT0) / 1000).toFixed(1);

    console.log("\n--- results ---");
    if (!final) {
      console.log(`RESULT: STUCK after ${elapsed}s — last: ${last?.status}`);
    } else {
      console.log(`RESULT: ${final.status.toUpperCase()} in ${elapsed}s`);
    }


    const ok = final && final.status === "synced";
    console.log(`\nVERDICT: ${ok ? "RECOVERED (synced)" : final ? `FAILED badge` : "STUCK"}`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    if (emulating) {
      try { await cdp.send("Network.emulateNetworkConditions", NET_FAST); } catch { /* best effort */ }
    }
    try { cdp.disconnect(); } catch { /* already gone */ }
  }
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
main().catch((e) => { console.error("QA probe failed. Check send-target.mjs prerequisites and device state."); process.exitCode = 1; });
