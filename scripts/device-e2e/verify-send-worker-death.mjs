/**
 * Device verification of manual-verification step 3 — "мёртвый crypto-воркер"
 * (send-wedge fix: liveness caps in src/shared/lib/crypto-worker/bridge.ts).
 *
 * The OS reaping the crypto worker process is not reproducible on demand, so
 * this script simulates exactly that failure mode at the only seam the bridge
 * observes: a `Worker` object that accepts postMessage() but never answers and
 * never fires onerror. A kill-switch wrapper is injected via
 * Page.addScriptToEvaluateOnNewDocument BEFORE the app boots:
 *
 *   phase A — the crypto worker is REAL and answers: message A must sync fast
 *             (proves the stub itself didn't break normal operation);
 *   phase B — `window.__cryptoWorkerKilled = true`: the wrapper silently drops
 *             every postMessage to the crypto worker (the WebView page keeps
 *             living — same as the OS killing only the worker process). Message
 *             B's encrypt burns the 20 s liveness cap, rejects with the
 *             "Worker error" infra prefix, and the main-thread fallback in
 *             matrix-crypto `_encrypt` must carry the send to `synced`;
 *   phase C — the worker already responded before, so by design the bridge
 *             keeps it alive and does NOT downgrade support (transient-crash
 *             heuristic): message C burns its own 20 s cap and falls back too.
 *             It must still reach `synced` — repeated fallbacks never wedge.
 *
 * Expected logcat evidence:
 *   "[worker-death-stub] crypto worker wrapped with kill switch"
 *   "[worker-death-stub] kill switch ON — dropping postMessage silently"
 *   "[pcrypto] crypto worker unavailable, encrypting on main thread"
 * and NO eternal "sending": B and C settle bounded (~20 s cap + send).
 *
 * Cleanup: the injected script is discarded and the page reloaded in `finally`,
 * so the device is left with a real crypto worker.
 *
 * Every CDP/adb await carries a deadline (`timed`) and the session is wrapped
 * in `harden()`: a frozen renderer or a stale devtools socket must surface as
 * a labelled TIMEOUT, never as a script that hangs silently with zero output.
 *
 * Usage: node scripts/device-e2e/verify-send-worker-death.mjs
 */
import { spawnSync } from "node:child_process";
// See send-target.mjs for the required QA environment and preflight checks.
import { readTarget, testDatabase, typeMessage, captureWindow, check } from "./send-target.mjs";
import { findAdb } from "../find-adb.mjs";
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const APP_ID = readTarget().app;
const MSG_A = `worker-death-A ${Date.now()}`;
const MSG_B = `worker-death-B ${Date.now()}`;
const MSG_C = `worker-death-C ${Date.now()}`;
const A_TIMEOUT_MS = 60_000;    // real worker: should sync in ~1–2 s
const B_TIMEOUT_MS = 150_000;   // 20 s cap + main-thread fallback + PUT
const C_TIMEOUT_MS = 150_000;
const BOOT_TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True while the keyguard covers the screen. A locked device puts the app in
 *  the background: Android (aggravated by this MTK build's cached-app killer)
 *  freezes and then kills it — CDP hangs and the run dies mid-way (observed
 *  20.12.2026: "Killing … cached idle & background restricted"). Fail fast
 *  with a clear message instead. */
function keyguardShowing(adbPath) {
  const out = spawnSync(adbPath, ["shell", "dumpsys", "window"], { encoding: "utf8", timeout: 15_000 });
  return /mDreamingLockscreen=true/.test(out.stdout || "");
}

/** Every CDP/adb await gets a deadline: a hang must surface as a labelled
 *  TIMEOUT, not as a script that sits silently for 15 minutes. */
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

/** Kill-switch wrapper around the REAL Worker, injected before app boot.
 *  Only the crypto worker is wrapped (URL match); sync-store / key-pair /
 *  qr-scanner workers pass through untouched. */
const STUB_SOURCE = `
(() => {
  const RealWorker = window.Worker;
  window.__cryptoWorkerKilled = false;
  window.Worker = function (url, opts) {
    const u = String(url && url.href ? url.href : url);
    const isCrypto = /crypto\\.worker/i.test(u);
    if (!isCrypto) return opts === undefined ? new RealWorker(url) : new RealWorker(url, opts);
    const real = new RealWorker(url, opts);
    const stub = {
      postMessage(msg, transfer) {
        if (window.__cryptoWorkerKilled) {
          console.warn("[worker-death-stub] kill switch ON — dropping postMessage silently:", msg && msg.type);
          return;
        }
        return real.postMessage(msg, transfer);
      },
      terminate() { try { real.terminate(); } catch { /* already dead */ } },
      addEventListener(...a) { return real.addEventListener(...a); },
      removeEventListener(...a) { return real.removeEventListener(...a); },
      dispatchEvent(...a) { return real.dispatchEvent(...a); },
    };
    Object.defineProperty(stub, "onmessage", {
      get() { return real.onmessage; },
      set(v) { real.onmessage = v; },
    });
    Object.defineProperty(stub, "onerror", {
      get() { return real.onerror; },
      set(v) { real.onerror = v; },
    });
    console.warn("[worker-death-stub] crypto worker wrapped with kill switch:", u);
    return stub;
  };
  window.Worker.prototype = RealWorker.prototype;
})();
`;

/** Wait until the app booted after the reload and the configured QA room is open. */
async function waitForChat(cdp, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await check(cdp)) return true;
    } catch { /* The QA operator may need to reopen the room after reload. */ }
    await sleep(1_500);
  }
  return false;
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
  console.log("[worker-death] locating webview socket and connecting CDP…");
  const raw = await connectWithRetry(adbPath);
  const cdp = harden(raw);
  let shouldRestart = false;
  let scriptId = null;
  try {
    const dbName = await testDatabase(cdp);
    const readLogs = captureWindow(adbPath);
    // 1. Inject the kill-switch wrapper, then cold-start the app under it.
    console.log("[worker-death] injecting stub, reloading app…");
    await cdp.send("Page.enable");
    const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: STUB_SOURCE });
    shouldRestart = true;
    scriptId = added.scriptId;
    console.log("Stub injected. Reopen the QA room after reload if needed.");
    try { await cdp.evalJs("location.reload()"); } catch { /* navigation may kill the eval context — fine */ }
    if (!(await waitForChat(cdp, BOOT_TIMEOUT_MS))) {
      throw new Error("app did not boot into the configured QA room after reload with the stub");
    }

    // 2. Phase A — real worker answers: A must sync fast.
    console.log("[worker-death] phase A: sending with the REAL worker…");
    await typeMessage(cdp, MSG_A);
    const tA = Date.now();
    const a = await pollUntilSettled(cdp, dbName, MSG_A, A_TIMEOUT_MS);
    const aS = ((Date.now() - tA) / 1000).toFixed(1);
    console.log(`A (worker alive): ${a.row ? a.row.status.toUpperCase() : "NOT FOUND"} in ${aS}s`);
    if (!a.row || a.row.status !== "synced") {
      throw new Error(`phase A failed — real worker under the wrapper did not deliver (status: ${a.row ? a.row.status : "row not found"})`);
    }

    // 3. Phase B — "OS reaps the worker process": postMessages die silently.
    console.log("[worker-death] phase B: flipping the kill switch (worker goes silent)…");
    await cdp.evalJs("window.__cryptoWorkerKilled = true");
    await typeMessage(cdp, MSG_B);
    const tB = Date.now();
    const b = await pollUntilSettled(cdp, dbName, MSG_B, B_TIMEOUT_MS);
    const bS = ((Date.now() - tB) / 1000).toFixed(1);
    console.log(`B (worker silent): ${b.row ? b.row.status.toUpperCase() : "NOT FOUND"} in ${bS}s`);

    // 4. Phase C — worker responded before, so support is NOT downgraded by
    //    design: C burns its own cap and falls back too, but must still land.
    console.log("[worker-death] phase C: second message under the silent worker…");
    await typeMessage(cdp, MSG_C);
    const tC = Date.now();
    const c = await pollUntilSettled(cdp, dbName, MSG_C, C_TIMEOUT_MS);
    const cS = ((Date.now() - tC) / 1000).toFixed(1);
    console.log(`C (worker still silent): ${c.row ? c.row.status.toUpperCase() : "NOT FOUND"} in ${cS}s`);

    // 5. logcat evidence.
    const lines = readLogs();
    const stubbed = lines.filter((l) => /worker-death-stub/.test(l));
    const fallbacks = lines.filter((l) => /crypto worker unavailable, encrypting on main thread/i.test(l));
    const timeouts = lines.filter((l) => /request timed out after \d+ms/i.test(l));
    console.log(`\nstub lines (${stubbed.length}):`);
    console.log(`main-thread encrypt fallbacks (${fallbacks.length}):`);
    console.log(`worker request timeouts (${timeouts.length}):`);

    const okA = a.row && a.row.status === "synced";
    const okB = b.row && b.row.status === "synced" && b.row.eventId;
    const okC = c.row && c.row.status === "synced" && c.row.eventId;
    const fallbackFired = fallbacks.length > 0;
    const boundedB = b.row && b.row.status === "synced" && b.elapsedMs < 60_000;
    console.log(
      `\nVERDICT: A=${okA ? "synced (worker path ok)" : "FAIL"} ` +
      `B=${okB ? `synced via main-thread fallback in ${bS}s` : b.row ? b.row.status : "?"} ` +
      `C=${okC ? `synced via fallback in ${cS}s` : c.row ? c.row.status : "?"} ` +
      `fallbackFired=${fallbackFired} boundedB=${boundedB}`,
    );
    process.exitCode = okA && okB && okC && fallbackFired && boundedB ? 0 : 1;
  } finally {
    // Leave the device healthy: this WebView's CDP may not return a scriptId
    // for addScriptToEvaluateOnNewDocument (observed 20.12.2026), so
    // discardScriptSource can be a no-op — the reliable cleanup is restarting
    // the app process, which drops the injected script with the old target.
    if (scriptId !== null && scriptId !== undefined) {
      try { await timed(cdp.send("Page.discardScriptSource", { scriptId }), 10_000, "discardScriptSource"); } catch { /* best effort */ }
    }
    await cdp.disconnect();
    if (shouldRestart) restartQaApp(adbPath);
  }
}

function restartQaApp(adbPath) {
  spawnSync(adbPath, ["shell", "am", "force-stop", APP_ID], { timeout: 15_000 });
  // Pause before relaunching: on the P80 (MTK, WebView 159) an immediate
  // restart after force-stop can leave the WebView unable to spawn its
  // sandboxed renderer ("Unable to launch app …: process is bad",
  // cr_ChildProcessConn "Failed to establish the service connection") —
  // observed 20.12.2026, the broken state survived app restarts until a
  // device reboot. A few seconds of settling avoids tripping it.
  spawnSync(adbPath, ["shell", "sleep", "8"], { timeout: 20_000 });
  spawnSync(adbPath, ["shell", "am", "start", "-n", APP_ID + "/com.forta.chat.MainActivity"], { timeout: 15_000 });
  console.log("[worker-death] app restarted clean (stub gone with the old process)");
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
