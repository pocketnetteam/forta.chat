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
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const MSG_A = `hang-verify-A ${Date.now()}`;
const MSG_B = `hang-verify-B ${Date.now()}`;
const LATENCY_MS = 20_000;      // > the SDK's 15 s send deadline → PUT hangs
const HANG_PHASE_MS = 35_000;   // ~2 hung attempts + backoffs, then recover
const RECOVER_TIMEOUT_MS = 150_000;
const CHAT_NAME = "maxtest";
const MAXTEST_ROOM_IDS = new Set([
  "!ETmBLaLEFqwqoGhtmn:matrix.pocketnet.app",
  "!McQPePpBDHyIOLfaPc:matrix.pocketnet.app",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logcat(adbPath, args) {
  return spawnSync(adbPath, ["logcat", ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

const NET_FAST = { offline: false, latency: 0, downloadThroughput: 20_000_000, uploadThroughput: 5_000_000 };
const NET_HANG = { offline: false, latency: LATENCY_MS, downloadThroughput: 2_000_000, uploadThroughput: 500_000 };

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
  logcat(adbPath, ["-c"]);
  const socket = await findWebviewSocket(adbPath, "com.forta.chat");
  const cdp = await connectCdp(adbPath, socket);
  let emulating = false;
  try {
    const dbName = await cdp.evalJs(
      "indexedDB.databases().then(function(dbs){ var m = dbs.find(function(d){ return d.name && d.name.indexOf('bastyon-chat-') === 0; }); return m ? m.name : null; })",
    );
    if (!dbName) throw new Error("bastyon-chat-* IndexedDB not found — is the app logged in?");
    console.log("db:", dbName);

    let state = await chatOpenState(cdp);
    if (!(state.textareaVisible && state.headerHit)) {
      const opened = await openChatFromList(cdp);
      if (!opened) throw new Error(`could not open the "${CHAT_NAME}" chat`);
      await sleep(2_000);
      state = await chatOpenState(cdp);
      if (!(state.textareaVisible && state.headerHit)) throw new Error(`chat not open: ${JSON.stringify(state)}`);
    }
    console.log("chat open, route:", await cdp.route());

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
      const known = r.row ? MAXTEST_ROOM_IDS.has(r.row.roomId) : false;
      console.log(`${label}: ${r.row ? r.row.status.toUpperCase() : "NOT FOUND"} in ${((r.elapsedMs) / 1000).toFixed(1)}s (maxtest room: ${known}) ${r.row ? JSON.stringify(r.row) : ""}`);
      return r.row;
    };
    console.log(`\n--- results (total ${totalS}s since A sent) ---`);
    const rowA = report("A", a);
    const rowB = report("B", b);

    // 5. logcat evidence window.
    const dump = logcat(adbPath, ["-d", "-v", "time"]);
    const lines = (dump.stdout || "").split(/\r?\n/);
    const timeouts = lines.filter((l) => /timed out after 15000ms|Send event timed out/i.test(l));
    const syncEngine = lines.filter((l) => /SyncEngine/i.test(l));
    const workerErrors = lines.filter((l) => /Worker error|crypto worker unavailable/i.test(l));
    console.log(`\nfetch-deadline hits (${timeouts.length}):`);
    for (const l of timeouts.slice(-8)) console.log(" ", l.trim().slice(0, 200));
    console.log(`SyncEngine lines (${syncEngine.length}):`);
    for (const l of syncEngine.slice(-12)) console.log(" ", l.trim().slice(0, 220));
    console.log(`worker-fallback lines (${workerErrors.length}):`);
    for (const l of workerErrors.slice(-6)) console.log(" ", l.trim().slice(0, 200));

    const okA = rowA && rowA.status === "synced";
    const okB = rowB && rowB.status === "synced";
    const deadlineFired = timeouts.length > 0;
    console.log(`\nVERDICT: A=${okA ? "synced" : rowA ? rowA.status : "?"} B=${okB ? "synced" : rowB ? rowB.status : "?"} deadlineFired=${deadlineFired} workerClean=${workerErrors.length === 0}`);
    process.exitCode = okA && okB ? 0 : 1;
  } finally {
    if (emulating) {
      try { await cdp.send("Network.emulateNetworkConditions", NET_FAST); } catch { /* best effort */ }
    }
    cdp.disconnect();
  }
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
main().catch((e) => { console.error("ERR", e); process.exitCode = 1; });
