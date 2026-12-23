/**
 * Device verification: text send reaches `synced` (or a bounded `failed`)
 * instead of sticking on "sending" — the send-wedge fix (worker liveness
 * caps in crypto-worker/bridge.ts + MESSAGE_ENCRYPT/SEND_EVENT timeouts in
 * sync-engine.ts + stale-echo resend in send-transport/matrix-client).
 *
 * Flow: make sure the configured QA room is open, type a unique body through the
 * real composer (native setter + input event), click the real send button
 * via CDP, then poll the app's own Dexie DB (`bastyon-chat-*`, messages
 * table) for the status transition.
 *
 * Usage: node scripts/device-e2e/verify-send-device.mjs [message] [timeoutMs]
 */
// See send-target.mjs for the required QA environment and preflight checks.
import { readTarget, testDatabase, typeMessage } from "./send-target.mjs";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const APP_ID = readTarget().app;
const MESSAGE = process.argv[2] || `device-send-verify ${Date.now()}`;
const TIMEOUT_MS = Number(process.argv[3] || 90_000);
const POLL_MS = 1_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reads one message row by exact content match via a REVERSE cursor (new
 *  rows have the highest auto-increment localId, so the scan stops after a
 *  few rows instead of walking the whole table). */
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
                  eventId: v.eventId || null, sendError: v.sendError || null,
                  timestamp: v.timestamp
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

async function main() {
  const adbPath = findAdb();
  const socket = await findWebviewSocket(adbPath, APP_ID);
  const cdp = await connectCdp(adbPath, socket);
  try {
    const dbName = await testDatabase(cdp);
    await typeMessage(cdp, MESSAGE);
    // 4. Poll Dexie for the status transition.
    const t0 = Date.now();
    let last = null;
    let final = null;
    while (Date.now() - t0 < TIMEOUT_MS) {
      last = await cdp.evalJs(readMessageJs(dbName, MESSAGE));
      if (last && (last.status === "synced" || last.status === "failed")) { final = last; break; }
      await sleep(POLL_MS);
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

    if (!final) {
      console.log(`RESULT: STUCK after ${elapsed}s — last status: ${last ? last.status : "row not found"}`);
    } else {
      console.log(`RESULT: ${final.status.toUpperCase()} in ${elapsed}s`);
    }

    process.exitCode = final && final.status === "synced" ? 0 : 1;
  } finally {
    cdp.disconnect();
  }
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
main().catch((e) => { console.error("QA probe failed. Check send-target.mjs prerequisites and device state."); process.exitCode = 1; });
