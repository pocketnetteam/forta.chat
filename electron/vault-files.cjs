/**
 * Files of our own for the vault. Those of the page will not do: half a record at
 * their end, after a full disk or a power cut, costs all that is written later.
 * Here a file is replaced as a whole, and after a kill it is the old one or the
 * new one. What is in them: src/shared/lib/vault/file-journal.ts. The same as
 * VaultFiles.kt.
 */
const fs = require("fs/promises");
const path = require("path");
const { setTimeout: sleep } = require("timers/promises");

const FILES = new Map([["vault", "vault.json"], ["snapshot", "vault-snapshot.json"]]);
const newOf = (file) => `${file}.new`;
const VAULT_FILE_NAMES = [...FILES.values()].flatMap((name) => [name, newOf(name)]);

/** On Windows another program may just be reading the file. */
const BUSY = new Set(["EACCES", "EBUSY", "EPERM"]);
const TRIES = 10;
const PAUSE_MS = 50;

/** @param {string} folder where the session of the page keeps its data */
function createVaultFiles(folder) {
  let last = Promise.resolve();

  /** One after the other. What goes wrong has a path in its message: only the code goes to the page. */
  function inTurn(name, work) {
    const result = last.then(() => {
      if (!FILES.has(name)) throw new Error("no such file");
      return work(path.join(folder, FILES.get(name)));
    }).catch((error) => { throw new Error(`The vault file: ${error.code ?? error.message}`); });
    last = result.catch(() => undefined);
    return result;
  }

  return {
    /** Null: there is none. */
    read: (name) => inTurn(name, async (file) => {
      await remove(newOf(file)); // of a kill in the middle: plain keys may be in it
      try {
        return await fs.readFile(file, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    }),

    /** On the disk when it resolves. If it rejects, the old one is still there. Null deletes it. */
    write: (name, text) => inTurn(name, async (file) => {
      if (text === null) await remove(file);
      else if (typeof text === "string") await replace(file, text);
      else throw new Error("no text");
      await syncFolder(folder);
    }),
  };
}

async function replace(file, text) {
  try {
    const next = await fs.open(newOf(file), "w", 0o600);
    try {
      await next.writeFile(text);
      await next.sync();
    } finally {
      await next.close();
    }
    await patiently(() => fs.rename(newOf(file), file));
  } catch (error) {
    await remove(newOf(file)).catch(() => undefined);
    throw error;
  }
}

const remove = (file) => patiently(() => fs.rm(file, { force: true }));

async function patiently(task) {
  for (let left = TRIES; ; left--) {
    try {
      return await task();
    } catch (error) {
      if (left === 0 || !BUSY.has(error.code)) throw error;
      await sleep(PAUSE_MS);
    }
  }
}

/** Without it a power cut could bring back the file from before. Windows has no such thing. */
async function syncFolder(folder) {
  try {
    const handle = await fs.open(folder, "r");
    await handle.sync().finally(() => handle.close());
  } catch {
    // Then the disk does it a little later.
  }
}

module.exports = { createVaultFiles, VAULT_FILE_NAMES };
