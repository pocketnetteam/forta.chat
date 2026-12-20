/**
 * Device verification: text send reaches `synced` (or a bounded `failed`)
 * instead of sticking on "sending" — the send-wedge fix (worker liveness
 * caps in crypto-worker/bridge.ts + MESSAGE_ENCRYPT/SEND_EVENT timeouts in
 * sync-engine.ts + stale-echo resend in send-transport/matrix-client).
 *
 * Flow: make sure the maxtest chat is open (header + composer detection,
 * list-row click fallback with scrolling), type a unique body through the
 * real composer (native setter + input event), click the real send button
 * via CDP, then poll the app's own Dexie DB (`bastyon-chat-*`, messages
 * table) for the status transition. Console/logcat errors are captured.
 *
 * Usage: node scripts/device-e2e/verify-send-device.mjs [message] [timeoutMs]
 */
import { spawnSync } from "node:child_process";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const MESSAGE = process.argv[2] || `device-send-verify ${Date.now()}`;
const TIMEOUT_MS = Number(process.argv[3] || 90_000);
const POLL_MS = 1_000;
const CHAT_NAME = "maxtest";
const MAXTEST_ROOM_IDS = new Set([
  "!ETmBLaLEFqwqoGhtmn:matrix.pocketnet.app",
  "!McQPePpBDHyIOLfaPc:matrix.pocketnet.app",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logcat(adbPath, args) {
  return spawnSync(adbPath, ["logcat", ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

/** Is the maxtest chat already open? Header title near the top of the
 *  screen + a visible composer textarea. */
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

/** Click a chat-list row whose leaf text is exactly the chat name, scrolling
 *  the list container in steps when the row is virtualized out. */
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
          if (r.top < 0 || r.bottom > window.innerHeight) continue;
          if ((btn.textContent || '').trim().indexOf(name) === -1) continue;
          // Must look like a chat row (avatar + title), not the header.
          if (r.top < 160) continue;
          btn.click();
          return true;
        }
        return false;
      })()
    `);
    if (clicked) return true;
    // Scroll the chat list down and retry (virtualized rows).
    await cdp.evalJs(`
      (function(){
        var scroller = document.querySelector('.select-text');
        var root = scroller ? scroller.closest('div[class*="overflow"]') || scroller.parentElement : null;
        var el = root;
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
              if (v && v.content === ${JSON.stringify(content)}) {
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
  logcat(adbPath, ["-c"]); // clean capture window
  const socket = await findWebviewSocket(adbPath, "com.forta.chat");
  const cdp = await connectCdp(adbPath, socket);
  try {
    // 0. DB name (namespaced by the logged-in user's hex address).
    const dbName = await cdp.evalJs(
      "indexedDB.databases().then(function(dbs){ var m = dbs.find(function(d){ return d.name && d.name.indexOf('bastyon-chat-') === 0; }); return m ? m.name : null; })",
    );
    if (!dbName) throw new Error("bastyon-chat-* IndexedDB not found — is the app logged in?");
    console.log("db:", dbName);

    // 1. Make sure the maxtest chat is open.
    let state = await chatOpenState(cdp);
    if (!(state.textareaVisible && state.headerHit)) {
      console.log("chat not open, trying list row…", JSON.stringify(state));
      const opened = await openChatFromList(cdp);
      if (!opened) throw new Error(`could not open the "${CHAT_NAME}" chat`);
      await sleep(2_000);
      state = await chatOpenState(cdp);
      if (!(state.textareaVisible && state.headerHit)) {
        throw new Error(`"${CHAT_NAME}" chat did not open: ${JSON.stringify(state)}`);
      }
    }
    console.log("chat open:", JSON.stringify(state), "route:", await cdp.route());

    // 2. Type the unique body into the composer (native setter + input event
    //    so Vue's v-model sees it — same technique as perf-send-message.mjs).
    const typed = await cdp.evalJs(`
      (function(){
        var tas = Array.prototype.filter.call(document.querySelectorAll('textarea'), function(el){ return el.offsetParent !== null; });
        if (!tas.length) return false;
        var ta = tas[tas.length - 1];
        var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(MESSAGE)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    `);
    if (!typed) throw new Error("composer textarea not found — did the chat open?");
    await sleep(600);

    // 3. Click the real send button (data-testid IS visible to CDP/DOM
    //    queries, unlike Maestro). Retry once if Vue hasn't enabled it yet.
    let sendBtn = "NO_BUTTON";
    for (let i = 0; i < 4; i++) {
      sendBtn = await cdp.evalJs(
        "(function(){ var b = document.querySelector('[data-testid=\"send-button\"]'); if (!b) return 'NO_BUTTON'; if (b.disabled) return 'DISABLED'; b.click(); return 'CLICKED'; })()",
      );
      if (sendBtn === "CLICKED") break;
      if (sendBtn === "NO_BUTTON") throw new Error("send button not rendered — composer empty?");
      await sleep(500); // DISABLED → wait for Vue re-render
    }
    console.log("send button:", sendBtn);
    if (sendBtn !== "CLICKED") throw new Error(`send button state: ${sendBtn}`);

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
      console.log("last row:", JSON.stringify(last));
    } else {
      const knownRoom = MAXTEST_ROOM_IDS.has(final.roomId);
      console.log(`RESULT: ${final.status.toUpperCase()} in ${elapsed}s (maxtest room: ${knownRoom})`);
      console.log("row:", JSON.stringify(final));
    }

    // 5. Console/error window from logcat.
    const dump = logcat(adbPath, ["-d", "-v", "time"]);
    const lines = (dump.stdout || "").split(/\r?\n/);
    const interesting = lines.filter((l) =>
      /SyncEngine|pcrypto|CryptoBridge|Worker error|timed out|send-error|Uncaught|FATAL/i.test(l),
    );
    console.log(`\nlogcat interesting lines (${interesting.length}):`);
    for (const l of interesting.slice(-40)) console.log(" ", l);
    process.exitCode = final && final.status === "synced" ? 0 : 1;
  } finally {
    cdp.disconnect();
  }
}

// process.exit() can truncate piped stdout before it flushes (a lost "ERR"
// line looks like a silent death) — exit naturally with the failure code.
main().catch((e) => { console.error("ERR", e); process.exitCode = 1; });
