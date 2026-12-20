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
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const MSG = `kill-verify ${Date.now()}`;
const LATENCY_MS = 20_000;
const CHAT_NAME = "maxtest";
const MAXTEST_ROOM_IDS = new Set([
  "!ETmBLaLEFqwqoGhtmn:matrix.pocketnet.app",
  "!McQPePpBDHyIOLfaPc:matrix.pocketnet.app",
]);
const RECOVER_TIMEOUT_MS = 240_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP_ID = "com.forta.chat";
const LAUNCHER = `${APP_ID}/.MainActivity`;

function adb(adbPath, args, opts = {}) {
  return spawnSync(adbPath, args, { encoding: "utf8", ...opts });
}

function logcat(adbPath, args) {
  return adb(adbPath, ["logcat", ...args], { maxBuffer: 32 * 1024 * 1024 });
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

async function typeAndSend(cdp, text) {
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
    if (state === "NO_BUTTON") throw new Error("send button not rendered");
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
  // Keep the screen awake for the whole run: a dark screen lets Android freeze
  // the app process (e2e/README.md "Keep the screens on") — a frozen WebView
  // stops answering CDP and the post-restart reconnect hangs until it looks
  // like a silent script death. Same convention as scripts/e2e-call.sh.
  adb(adbPath, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
  adb(adbPath, ["shell", "svc", "power", "stayon", "true"]);
  logcat(adbPath, ["-c"]);
  let cdp = await connectFresh(adbPath);
  let emulating = false;
  try {
    const dbName = await cdp.evalJs(
      "indexedDB.databases().then(function(dbs){ var m = dbs.find(function(d){ return d.name && d.name.indexOf('bastyon-chat-') === 0; }); return m ? m.name : null; })",
    );
    if (!dbName) throw new Error("bastyon-chat-* IndexedDB not found");
    console.log("db:", dbName);

    let state = await chatOpenState(cdp);
    if (!(state.textareaVisible && state.headerHit)) {
      const opened = await openChatFromList(cdp);
      if (!opened) throw new Error(`could not open "${CHAT_NAME}"`);
      await sleep(2_000);
      state = await chatOpenState(cdp);
      if (!(state.textareaVisible && state.headerHit)) throw new Error(`chat not open: ${JSON.stringify(state)}`);
    }

    // 1. Hang the network, send, confirm the op is claimed ("syncing").
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", NET_HANG);
    emulating = true;
    await typeAndSend(cdp, MSG);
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
    console.log("op before kill:", JSON.stringify(opBefore), `(t+${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    if (opBefore?.status !== "syncing") {
      console.log("WARN: op was not in \"syncing\" at kill time — the kill may land between attempts; recovery check still valid");
    }

    // 2. Kill the app mid-send, then relaunch with the network STILL hung
    //    (the orphaned SENDING echo must survive the restart).
    console.log("force-stopping the app mid-send…");
    adb(adbPath, ["shell", "am", "force-stop", APP_ID]);
    await sleep(2_000);
    adb(adbPath, ["shell", "am", "start", "-n", LAUNCHER]);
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
    console.log("op after recovery:", JSON.stringify(lastOp));
    if (!final) {
      console.log(`RESULT: STUCK after ${elapsed}s — last: ${JSON.stringify(last)}`);
    } else {
      const known = MAXTEST_ROOM_IDS.has(final.roomId);
      console.log(`RESULT: ${final.status.toUpperCase()} in ${elapsed}s (maxtest room: ${known})`);
      console.log("row:", JSON.stringify(final));
    }

    const dump = logcat(adbPath, ["-d", "-v", "time"]);
    const lines = (dump.stdout || "").split(/\r?\n/);
    const interesting = lines.filter((l) =>
      /SyncEngine|Recovering|stale|not retried|Worker error|timed out|Uncaught|FATAL/i.test(l),
    );
    console.log(`\nlogcat interesting lines (${interesting.length}):`);
    for (const l of interesting.slice(-30)) console.log(" ", l.trim().slice(0, 220));

    const ok = final && final.status === "synced";
    console.log(`\nVERDICT: ${ok ? "RECOVERED (synced)" : final ? `FAILED badge (${final.sendError})` : "STUCK"}`);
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
main().catch((e) => { console.error("ERR", e); process.exitCode = 1; });
