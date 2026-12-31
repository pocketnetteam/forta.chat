/**
 * CryptoBridge — main-thread proxy for the Crypto Web Worker.
 *
 * Provides Promise-based API for encrypt/decrypt operations.
 * All heavy crypto runs in the Worker; main thread never blocks.
 */

import type {
  WorkerRequest,
  WorkerResponse,
  DecryptRequest,
  EncryptRequest,
  DecryptFileRequest,
  FocusRequest,
} from "./crypto.worker";

// ---------------------------------------------------------------------------
// Singleton worker
// ---------------------------------------------------------------------------

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (e: Error) => void; isFile: boolean }
>();

/** The chat on screen. Kept here as well, for a worker created later. */
let focusedRoom: string | null = null;

/** When the worker last answered a text request (or was created). */
let lastTextAnswerAt = 0;

/** Liveness cap for text encrypt/decrypt requests. The bridge's `send()`
 *  used to settle ONLY on a worker response, an `onerror`, or an explicit
 *  terminate — a worker that dies silently (Android WebView: the OS reaps
 *  the worker process, or a module-worker script never loads without firing
 *  onerror) swallowed every later postMessage forever. Callers then hung
 *  with no timeout of their own (the text-send path in SyncEngine had
 *  none), so the message sat on "sending" for eternity and the room's FIFO
 *  blocked every later message. On expiry the request rejects with the
 *  infra prefix so the existing `isWorkerInfraError` main-thread fallbacks
 *  in matrix-crypto (`_encrypt` / `_decrypt`) fire instead.
 *  20 s is orders of magnitude above the legitimate cost (pbkdf2 ×1 +
 *  secp256k1 + AES-SIV is milliseconds) and below SyncEngine's
 *  MESSAGE_ENCRYPT_TIMEOUT_MS (30 s), so the fallback always wins the race.
 *
 *  A decrypt request may wait longer: after hours offline hundreds of them
 *  queue up. For those the cap is the time since the worker last answered,
 *  not since they were sent. The main thread is no help against a long queue:
 *  it would freeze the screen over messages the worker still works through. */
export const WORKER_REQUEST_TIMEOUT_MS = 20_000;

/** A timer that fires this late means the main thread was not running. */
const FROZEN_MS = 1_000;
/** Then the answers that arrived meanwhile are read first. */
const AFTER_FREEZE_MS = 1_000;

/** Longer cap for `decryptFile`: PBKDF2 + AES-CBC over a transferred buffer
 *  can legitimately take a while on low-end devices for large attachments.
 *  Still finite — a silent worker death must surface as an infra error
 *  (main-thread fallback in `decryptFile`) instead of an eternal spinner. */
export const WORKER_FILE_TIMEOUT_MS = 120_000;

/** Set once the worker delivers ANY response — proof the script actually
 *  loaded and ran. Distinguishes a transient crash (keep using workers)
 *  from a script that can never load on this WebView (downgrade support,
 *  see onerror / WEE-92 N1). */
let workerEverResponded = false;

/** Pending requests belong to the current singleton. Drain them synchronously
 * before a replacement can start, including when termination follows a timeout. */
function discardWorker(reason: Error): void {
  const dropped = worker;
  worker = null;
  try { dropped?.terminate(); } catch { /* already dead */ }
  for (const p of pending.values()) p.reject(reason);
  pending.clear();
}

function getWorker(): Worker {
  if (!worker) {
    // Standard Vite worker — Vite bundles crypto.worker.ts as a separate chunk.
    // Polyfills (global, window, process) are handled inside the worker via
    // `import "./worker-polyfills"` as the first import in crypto.worker.ts.
    try {
      worker = new Worker(
        new URL("./crypto.worker.ts", import.meta.url),
        { type: "module" },
      );
    } catch (e) {
      console.error("[CryptoBridge] failed to create worker:", e);
      throw e;
    }
    const owner = worker;
    lastTextAnswerAt = Date.now();
    if (focusedRoom) tellFocus(worker);
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      if (worker !== owner) return;
      workerEverResponded = true;
      const { id, result, error } = e.data;
      const p = pending.get(id);
      // Files are decrypted beside the text queue, so they say nothing about it.
      if (!p?.isFile) lastTextAnswerAt = Date.now();
      if (!p) return;
      pending.delete(id);
      // Check presence, not truthiness: an empty error string (e.g. a
      // DOMException with no message) must still reject — treating it as
      // success would resolve with `undefined` and let corrupt data through
      // (WEE-92 C1).
      if (error !== undefined) {
        p.reject(new Error(error || "worker operation failed"));
      } else {
        p.resolve(result);
      }
    };
    worker.onerror = (e) => {
      if (worker !== owner) return;
      console.error("[CryptoBridge] worker error:", e.message, e.filename, e.lineno);
      // Drop the broken instance. On WebViews where the module-worker script
      // fails to LOAD (async — the constructor itself succeeds), a kept-alive
      // dead worker would swallow every later postMessage without ever
      // settling it: each request then burns its full caller-side timeout
      // with no fallback (WEE-92 H1). Re-creating per send keeps the failure
      // fast and lets callers' infra-error fallback fire instead.
      discardWorker(new Error("Worker error: " + e.message));
      // If the worker NEVER produced a response, the script most likely can't
      // load on this WebView at all (e.g. classic-worker engines ignoring
      // type:"module") — every future attempt would also fail. Downgrade the
      // support verdict so policy call sites (runFileDecrypt) return to the
      // serial main-thread queue instead of burning a worker construction +
      // infra-fallback per attachment forever (WEE-92 N1). A worker that has
      // responded before just crashed transiently — keep support on.
      if (!workerEverResponded) workerSupported = false;
    };
  }
  return worker;
}

function send<T>(
  msg: Omit<WorkerRequest, "id">,
  transfer?: Transferable[],
  timeoutMs: number = WORKER_REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Construct the worker BEFORE registering the pending entry: a throwing
    // constructor (e.g. re-creation after H1 teardown) must not leak a
    // never-settled entry in `pending`, and the rejection carries the infra
    // prefix so callers' fallback classification fires.
    let w: Worker;
    try {
      w = getWorker();
    } catch (e) {
      reject(new Error("Worker error: " + (e instanceof Error ? e.message : String(e))));
      return;
    }
    const id = nextId++;
    let settled = false;
    // Liveness timer: a worker that dies silently never answers, so without
    // this cap the entry below would sit in `pending` forever and every
    // caller (message encrypt, decrypt, file decrypt) would hang — this is
    // what pinned message sends on "sending" for eternity (the room FIFO
    // included) before the caps existed. The rejection carries the
    // "Worker error" infra prefix so the callers' isWorkerInfraError
    // fallbacks (main-thread crypto) fire; for the send path this cap must
    // stay below SyncEngine's MESSAGE_ENCRYPT_TIMEOUT_MS (30 s) so the
    // fallback wins the race instead of the engine timing out the attempt.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dueAt = 0;
    let frozenOnce = false;
    const waitAnother = (ms: number) => {
      dueAt = Date.now() + ms;
      timer = setTimeout(onDeadline, ms);
    };
    /** Time a request past its cap still gets, 0 = none. */
    const moreTime = (): number => {
      if (worker !== w) return 0;
      // This thread stood still (a freeze, or the phone suspended the app):
      // the answer may lie in its queue already.
      if (!frozenOnce && Date.now() - dueAt > FROZEN_MS) {
        frozenOnce = true;
        return AFTER_FREEZE_MS;
      }
      if (msg.type !== "decrypt") return 0;
      return Math.max(0, lastTextAnswerAt + timeoutMs - Date.now());
    };
    const onDeadline = () => {
      if (settled) return;
      const more = moreTime();
      if (more > 0) return waitAnother(more);
      settled = true;
      pending.delete(id);
      reject(
        new Error(`Worker error: ${msg.type} request timed out after ${timeoutMs}ms`),
      );
      // A worker that NEVER responded is a load failure on this WebView
      // (WEE-92 H1): drop it and downgrade the support verdict so later
      // calls go straight to the main thread instead of each burning a
      // full timeout. A worker that responded before may merely be busy
      // with a long file operation — keep it alive; this request falls
      // back on its own and later requests get their own caps.
      if (worker === w && !workerEverResponded) {
        discardWorker(new Error("Worker error: unavailable after request timeout"));
        workerSupported = false;
      }
    };
    waitAnother(timeoutMs);
    pending.set(id, {
      isFile: msg.type === "decryptFile",
      resolve: (v: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v as T);
      },
      reject: (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      },
    });
    // Transferables (large media buffers) move ownership instead of being
    // structured-cloned — the caller's buffer is detached after this call.
    try {
      w.postMessage({ ...msg, id }, transfer ?? []);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

function tellFocus(w: Worker): void {
  w.postMessage({ type: "focus", room: focusedRoom } satisfies FocusRequest);
}

/** Names the chat on screen: the worker reads its messages before those of
 *  other chats, also the ones that wait already. */
export function focusCryptoRoom(room: string | null): void {
  if (room === focusedRoom) return;
  focusedRoom = room;
  if (worker) tellFocus(worker);
}

/** Requests the worker has not answered yet, of all chats. */
export function pendingCryptoRequests(): number {
  return pending.size;
}

/** Matches the bridge's own infrastructure failures ("Worker error: ...",
 *  "Worker terminated") as opposed to application errors forwarded from the
 *  worker (e.g. a deterministic decrypt failure). The prefix and this
 *  classifier live together in this module so they can't drift apart. */
const WORKER_INFRA_ERROR_RE = /^Worker (error|terminated)/;

/** True for failures of the worker INFRASTRUCTURE (died, terminated,
 *  failed to load) — the operation may succeed elsewhere (e.g. a
 *  main-thread fallback). False for application errors the worker
 *  computed deterministically (wrong key, corrupt ciphertext): retrying
 *  those on another thread would fail identically. */
export function isWorkerInfraError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return WORKER_INFRA_ERROR_RE.test(msg);
}

/** True when a module Web Worker can be constructed in this environment.
 *  Lazily probes once (by creating the singleton worker) and caches the
 *  verdict — call sites use it to choose between the parallel worker path
 *  and the legacy sequential main-thread fallback (WEE-92). */
let workerSupported: boolean | null = null;
export function isCryptoWorkerSupported(): boolean {
  if (workerSupported === null) {
    try {
      getWorker();
      workerSupported = true;
    } catch {
      workerSupported = false;
    }
  }
  return workerSupported;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface CryptoUser {
  id: string;
  keys: string[];
}

/**
 * Decrypt a message in the Worker thread.
 * Returns the decrypted plaintext string.
 */
export function workerDecrypt(params: {
  room: string;
  users: CryptoUser[];
  myId: string;
  privateKeys: string[];
  targetUserId: string;
  encData: { encrypted: string; nonce: string };
  time: number;
  block: number;
}): Promise<string> {
  return send<string>({
    type: "decrypt",
    ...params,
  } as Omit<DecryptRequest, "id">);
}

/**
 * Encrypt a message in the Worker thread.
 * Returns { encrypted, nonce } for AES-SIV.
 */
export function workerEncrypt(params: {
  users: CryptoUser[];
  myId: string;
  privateKeys: string[];
  targetUserId: string;
  text: string;
  time: number;
  block: number;
}): Promise<{ encrypted: string; nonce: string }> {
  return send<{ encrypted: string; nonce: string }>({
    type: "encrypt",
    ...params,
  } as Omit<EncryptRequest, "id">);
}

/**
 * Decrypt a file attachment (PBKDF2 + AES-CBC) in the Worker thread.
 * The input buffer is TRANSFERRED (detached) — pass a copy if the caller
 * still needs it. Returns the decrypted bytes (also transferred, zero-copy).
 */
export function workerDecryptFile(
  data: ArrayBuffer,
  secret: string,
): Promise<ArrayBuffer> {
  return send<ArrayBuffer>(
    { type: "decryptFile", data, secret } as Omit<DecryptFileRequest, "id">,
    [data],
    WORKER_FILE_TIMEOUT_MS,
  );
}

/**
 * Terminate the worker (e.g. on logout).
 */
export function terminateCryptoWorker(): void {
  discardWorker(new Error("Worker terminated"));
}
