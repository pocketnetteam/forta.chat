# PIN lock: how it works and what it protects

## The vault

Without a PIN nothing is different from before: secrets are plain `localStorage` entries, and the app loads none of the
code below. With a PIN they are in the vault (`src/shared/lib/vault/`):

| Key | Content |
|---|---|
| `forta-chat:vault` | KDF parameters, two slots, two rings. Written rarely |
| `forta-chat:vault-data:<random id>` | one encrypted record per account: Matrix tokens, own profile, drafts, unsent queue, hidden chats |

```
PIN ── PBKDF2-SHA256, ≥ 600,000 rounds ──> stretched PIN
stretched PIN ── chained HMACs in the Android Keystore ──> slot key     (elsewhere: without this step)
slot key ── AES-256-GCM ──> slot ──> ring keys (random)
ring key ── AES-256-GCM ──> ring ──> per account: core key, data key (random)
core key ──> private key          data key ──> the account's record
```

- The slot of the main PIN holds the keys of both rings, the slot of the separate PIN only the key of its own ring. Both
  slots and both rings always exist and always have the same size, so the file does not tell whether a separate PIN is set.
- A PIN is not stored in any form. "Is it right" means "does it open a slot".
- `secretStorage` is what the app uses instead of `localStorage` for secrets; it decides by the key which account a value
  belongs to. A new secret needs an entry in `secret-storage.ts`, otherwise it stays readable.
- The recovery phrase of an account that is just being made never gets into `localStorage`. Without a PIN it is in
  `sessionStorage`, with one in the vault.

## Never without a readable copy of the keys

### Two places

`localStorage` never says when a change is on the disk. In the Android WebView (125) an entry was gone when the app was
killed at once or half a second after Home, and there after three seconds; in a busy desktop Chromium it took up to a
minute. A PIN that was just confirmed would be missing at the next start, and one that was just turned off would take the
keys with it: the plain copies not there yet, the vault gone.

So the vault is kept twice, by `VaultDisk` (`vault-disk.ts`): first in a **journal**, which says when a change is on the disk
and reads it back, and right after in **`localStorage`**. The app reads from there, because that answers at once, and the
other tabs learn of a change from there.

| The journal | |
|---|---|
| Android, desktop app | A file of our own, `vault.json` (`file-journal.ts`, `VaultFiles.kt`, `electron/vault-files.cjs`). The new one is written next to the old one, synced and renamed over it: after a kill, a full disk or a power cut it is the old one or the new one. On Android it is in `no_backup/`, on a computer next to the other data of the page |
| Browser, iPhone, a WebView that is too old | The database `forta-vault` (IndexedDB, `durability: "strict"`, `db-journal.ts`). **No secret may ever get in there unencrypted**: what is deleted from it stays readable in its files |

A database would be simpler everywhere, but it is not safe enough. After a power cut or a full disk its log can end with half
a record. LevelDB goes on writing behind that, and the next start drops what stands there, or Chromium deletes all databases
of the page. Tried with WebView 125 and Electron 40: whatever was confirmed after such a start was gone at the next one, new
PINs and the keys of new accounts too. `localStorage` has the same weakness, except that it is never deleted as a whole.

The page reaches the file on Android through a channel of its own (`VaultPort.kt`), not through the plugin: a debug build of
Capacitor writes into the log whatever a plugin is given.

Every start brings `localStorage` up to the journal (`VaultDisk.recover()`, called by `passLock()`), and so does every
change before it begins (`catchUp()` in `write-queue.ts`): another tab may have written a moment ago, and this one does not
see it in `localStorage` yet. If the PIN was turned off there meanwhile, the change fails and the page starts anew.
`localStorage` is the newer copy only if a browser has lost the last changes of its database, or a full disk did not let the
journal take back a failed step. The **turn** (`forta-chat:vault-turn`), a number that grows with every change and is in
both, tells. Until the journal is up again nothing is written, but a PIN opens the vault: a full disk keeps nobody out.

In a browser every tab has its own opened copy of the vault. What ends the vault for all of them counts from what is stored,
not from what this tab knows (`Vault.settled()`): turning the PIN off brings back the keys of accounts that another tab has
added, and the last sign-out of a tab leaves the vault alone if there is still an account in it. A tab keeps the account it
shows. If that one was signed out elsewhere, it starts anew.

### The order of the steps

| | The step in bold decides which copy counts |
|---|---|
| Set the PIN | Made in memory, opened from scratch with the PIN as the next start will do, compared with what went in → **journal: vault** → `localStorage`: vault → plain copies removed |
| Change a PIN, separate PIN, add or remove an account | **journal** → `localStorage` |
| Turn the PIN off, apps | **journal: "off" and the plain copies** → `localStorage`: plain copies, vault removed, mark |
| Turn the PIN off, browser | journal: "off", the vault stays → `localStorage`: plain copies, vault removed, **mark** |
| Last account signs out | **journal: "none", vault gone** → `localStorage` |

A failed step (full disk) takes back the ones before it, and the app says that nothing has changed. The **mark**
(`forta-chat:vault-mark`) is a random word written after each batch of plain entries. A `localStorage` without the mark of
the journal is older than the last change, and what is plain in it does not count: otherwise a kill could bring back an
account that has signed out since. An account that was added after the vault was made is never dropped as old.

Once the PIN is off, the file keeps the plain copies for good, next to `localStorage` with the same, and follows when an
account is added or signs out (`followPlain()`). In a browser the encrypted vault stays in the database for a day, until the
plain copies are on the disk for certain.

What a kill, a full disk or a power cut can still do, right after the app has said "done":

- PIN set or changed, account added or signed out: nothing, the next start finds it done. Only the lock
  screen may come once more after the last account has signed out, with nothing behind it.
- PIN turned off: in the apps nothing. In a browser the next start can still show the lock screen for up to a minute
  ("Enter your PIN once more"). The main PIN opens, and turning it off is finished then.
- Settings that are not secret (theme, mutes, pins) are plain `localStorage` as before and can lose the last changes, with
  and without a PIN. So can the accounts of somebody who never had a PIN: for them nothing is different from before.

`vault-kill.test.ts` stops the app at every write of every change with a `localStorage` as old as it can be, and lets it
live through random series of changes (some from another tab), kills, days, lost databases and a full disk.
