/**
 * New files for the localStorage of the page. What was removed from it stays
 * readable in the old ones, and with a PIN the plain keys must not. The page has
 * written down what else there is
 * (src/features/app-lock/model/storage-renewal.ts); the exchange happens at the
 * next start of the app, before there is a window.
 *
 * The old files are only moved. They are deleted when a PIN has opened the vault
 * that the page brought into the new ones. A page that finds no vault, or does
 * not come up at all, gets the old files back. The same as StorageRenewal.kt.
 */
const fs = require("fs");
const path = require("path");
const { VAULT_FILE_NAMES } = require("./vault-files.cjs");

const MAX_TRIES = 3;
const NOTE = "storage-renewal.json";
const LIVE = "Local Storage";
const PARKED = "Local Storage.old";
/** Of a page that is gone; a recovery phrase may have been in it. */
const SESSION = "Session Storage";

/** What pages leave behind, by name: this folder may hold other things too. */
const PAGE_DATA = [
  LIVE, PARKED, SESSION, ...VAULT_FILE_NAMES,
  "IndexedDB", "WebStorage", "Service Worker", "File System", "databases", "blob_storage",
  "Cache", "Code Cache", "Shared Dictionary", "SharedStorage", "shared_proto_db",
  "Network", "Network Persistent State", "Cookies", "Cookies-journal", "Trust Tokens", "Trust Tokens-journal",
  "DIPS", "DIPS-wal", "DIPS-shm",
];

const STEPS = /** @type {const} */ ([
  "NONE",
  /** At the next start. */
  "READY",
  /** The old files are parked. Unless the page finds the vault, they come back. */
  "MOVED",
  /** The page has the vault again. Nobody has opened it yet. */
  "FOUND",
  /** Somebody has: the old files only have to go. */
  "OPENED",
  /** Everything goes at the next start. */
  "ERASE",
]);

/** @param {string} folder where the session of the page keeps its data */
function createStorageRenewal(folder) {
  const at = (name) => path.join(folder, name);
  let note = readNote(at(NOTE));
  /** They could not be moved back in this process. The next one tries again; starting it at once would not help. */
  let isStuck = false;

  /** On the disk when it returns. Throws, and nothing has changed, if that fails. */
  function set(change) {
    const next = { ...note, ...change };
    writeNote(at(NOTE), next);
    note = next;
  }

  function putBack() {
    isStuck = fs.existsSync(at(PARKED)) && !(remove(at(LIVE)) && move(at(PARKED), at(LIVE)));
    if (!isStuck) set({ step: "NONE" });
  }

  function dropParked() {
    if (remove(at(PARKED))) set({ step: "NONE", tries: 0 });
  }

  function exchange() {
    const isClear = remove(at(PARKED));
    set({ step: isClear ? "MOVED" : "NONE", tries: note.tries + 1 });
    if (!isClear) return;
    remove(at(SESSION));
    if (fs.existsSync(at(LIVE)) && !move(at(LIVE), at(PARKED))) putBack();
  }

  function eraseAll() {
    for (const name of PAGE_DATA) remove(at(name));
    set({ step: "NONE", tries: 0 });
  }

  return {
    /** Before the first window. Never throws: the app has to come up. */
    onStart() {
      const task = { READY: exchange, MOVED: putBack, OPENED: dropParked, ERASE: eraseAll }[note.step];
      if (task) attempt(task, "written down");
    },

    /** False: it has not worked several times, and will not. */
    request() {
      if (note.tries >= MAX_TRIES) return false;
      if (note.step === "NONE") set({ step: "READY" });
      return true;
    },

    /** What the page says of the lock tells how far it got. True: it has no vault, and
     *  the app has to start again with the old files. */
    onPageState(hasPin, isLocked) {
      if (note.step === "READY" && !hasPin) set({ step: "NONE" }); // the plain keys are back, and meant to be
      if (note.step === "OPENED") dropParked();
      if (note.step !== "MOVED" && note.step !== "FOUND") return false;
      if (hasPin && !isLocked) {
        set({ step: "OPENED" });
        dropParked();
      } else set({ step: hasPin ? "FOUND" : "MOVED" });
      return !hasPin && !isStuck && fs.existsSync(at(PARKED));
    },

    /** The way out of a forgotten PIN. The app has to start again for it. False: the page has to do it. */
    eraseAtNextStart() {
      remove(at(PARKED)); // nothing may bring that back, whoever erases the rest
      return attempt(() => set({ step: "ERASE" }), "written down");
    },
  };
}

/** @returns {{ step: typeof STEPS[number], tries: number }} */
function readNote(file) {
  try {
    const { step, tries } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (STEPS.includes(step)) return { step, tries: Number(tries) || 0 };
  } catch {
    // Without a PIN there is none.
  }
  return { step: "NONE", tries: 0 };
}

function writeNote(file, note) {
  if (note.step === "NONE" && !note.tries) return fs.rmSync(file, { force: true });
  const next = `${file}.new`;
  const descriptor = fs.openSync(next, "w");
  try {
    fs.writeSync(descriptor, JSON.stringify(note));
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(next, file);
}

const remove = (target) =>
  attempt(() => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 }), "deleted");
const move = (from, to) => attempt(() => fs.renameSync(from, to), "moved");

/** Another program may be reading the files, or the disk may be full. */
function attempt(task, done) {
  try {
    task();
    return true;
  } catch (error) {
    console.warn(`[storage-renewal] not ${done}:`, error.code);
    return false;
  }
}

module.exports = { createStorageRenewal };
