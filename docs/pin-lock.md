# PIN lock and hidden chats: how they work and what they protect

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
  `sessionStorage`, with one in the vault, and `carryMnemonic` moves it when a PIN is set or turned off.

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

- PIN set or changed, account added or signed out, chat hidden: nothing, the next start finds it done. Only the lock
  screen may come once more after the last account has signed out, with nothing behind it.
- PIN turned off: in the apps nothing. In a browser the next start can still show the lock screen for up to a minute
  ("Enter your PIN once more"). The main PIN opens, and turning it off is finished then.
- Settings that are not secret (theme, mutes, pins) are plain `localStorage` as before and can lose the last changes, with
  and without a PIN. So can the accounts of somebody who never had a PIN: for them nothing is different from before.

`vault-kill.test.ts` stops the app at every write of every change with a `localStorage` as old as it can be, and lets it
live through random series of changes (some from another tab), kills, days, lost databases and a full disk.

### Plain keys leave the disk

Removing an entry does not remove it from the files: LevelDB only adds, and an old value stays readable for months. So the
apps get new files (`features/app-lock/model/storage-renewal.ts`, on Android `StorageRenewal.kt`, on computers
`electron/storage-renewal.cjs`):

1. The page writes everything that is not secret into the journal (`vault-snapshot.json`) and asks for new files.
2. At the next start of the app the old files are moved away before there is a page. The page finds `localStorage` empty
   and fills it from the journal.
3. Once a PIN has opened the vault from there the old files are deleted, and never come back. If the page does not find
   the vault, or does not come up, they do come back. After three tries that came to nothing it is left alone.

Settings changed after the last note (every five minutes, and on leaving the app) are lost with the exchange. Keys never.
A browser offers nothing of the kind: there old copies can stay in its files for long. The settings say so.

### The key in the hardware

Every vault has a Keystore key with a name of its own (`forta_vault_<id>`). Setting a PIN makes a new one and never touches
another; `sync` follows, because the Keystore does not promise that a new key is on the disk. Old ones go only when they are
older than a day and a PIN has opened the vault of a newer one. Turning the PIN off deletes none. All of them go when the
last account has signed out.

When the key is gone (the phone's credentials were reset, the data was copied from another phone), no PIN can open the
vault. The lock screen then says so, advises a restart first, and leads to erasing and signing in with the private key or
the 12 words. A Keystore that only fails for now does not count as a wrong PIN; after three failures in a row the same way
out is offered, and Back allows more tries. Nothing is ever deleted without being asked for.

## Locked, and what goes on meanwhile

There are two kinds of locked (`src/features/app-lock/model/app-lock.ts`):

- **The page starts.** `passLock()` in `src/app/index.ts` stands before `setupProviders()`: no store, router or SDK exists
  and nothing of an account has been read before a PIN has opened the vault.
- **The lock goes up over the running app** (left for longer than chosen, "Lock now", nobody at the computer, another tab
  locked). The app root is hidden with `visibility: hidden` and inert to keys, the private keys leave memory (`vault.veil()`),
  and the tokens stay, so messages and calls go on arriving. `closeVideos()` ends full screen and picture in picture.

The first load of an account (`quick-start.ts`: the newest chats, messages and calls before the first `/sync` is through)
keeps to this. At a locked start none of it runs, because there is no client. Under a lock over the running app it goes on
with the rest of the sync, so that calls ring, and nothing of it is seen. It serves the account on the screen only.

A PIN that opens other accounts than the running ones never switches in place. The page restarts, and a ticket carries the
opened keys over: in the memory of the Electron main process, or of the Android process, there encrypted with a key that
stays in the page. A browser has no such place and asks for the PIN once more.

| While locked | |
|---|---|
| Messages | A running app receives them. Nothing is marked as read |
| Notifications | "New message" without name and text (default), none, or full. `chatPrivacy()` decides in the page, `LockBook.messageFrom()` on Android. Those already shown lose name and text (Android) or go (browser, when another PIN is entered) |
| Calls | Ring in any case, named "Forta Chat" unless notifications are full. A running app answers without the PIN: the call lies in front of the lock, the chats stay closed. An app that has to start first asks for the PIN, because without it there is no token to answer with |
| Sharing, tapped notifications, links to groups | Wait and go on after the PIN (`canOpenChats()` in `App.vue`) |
| Links to people, QR codes, Bastywin codes | Wait in the QR store and open after the PIN (`waitWhile()`, set in `App.vue`). When another PIN starts the page anew, the link to a person still opens, for the account of that PIN. The code of a computer is a secret, is in no storage, and is lost |
| A voice or video message being recorded | Stops and waits in the preview: behind the lock nothing could switch the microphone off |
| Background sync | Goes on in a running app. A stopped app gets pushes only |

Wrong PINs: four are free, then follow 30 s, 1, 5, 15 and 30 min, then one try an hour. The counter is written before a
PIN is checked and survives a restart (not on a full disk). A right PIN does not reset it (the separate one could be
typed in between), instead one wrong entry is forgiven every hour. On Android the clock counts from the start of the
phone, so nobody can set it. In a browser and on a computer the counter lies next to the vault, in both places, and only
slows a person down.

### The PIN of a single account

The accounts of the other ring do not exist for the app: `SessionManager` lists what the vault has opened, and everything
else follows from it (switcher, settings, drafts, storage page, payments, pushers, polling of other accounts). Rules:

- Nothing says that there is a main PIN: the settings show "Change PIN" for this PIN only, and no "Turn off". The lock
  screen, the delays and the size of the vault are the same.
- Adding an account that is hidden there works like adding any other. The main PIN shows it once.
- Android shows notifications only for chats it knows to be of this account (`LockBook.exists()`): a push does not say
  whose it is. The page tells it the chats (`src/app/model/native-chat-rules.ts`), so a brand-new chat announces itself only
  while Forta is running. During the first load `rooms` has only the newest chats, so those the phone has stored are added.
- A notification tapped before the PIN that belongs to another account leads nowhere, without a message.
- "My QR code", the scanner and the card of a person work for this account only. The code of a hidden account opens the
  card of a stranger, like any other.

### Asked for once more

`confirmPin()` (`shared/lib/app-lock/pin-prompt.ts`) asks in the middle of the open app before hidden chats, the private
key and the QR code for signing in are shown. Without a PIN it lets everybody through.

### Android

`android/.../plugins/applock/`. What the page cannot have:

| | |
|---|---|
| `Keystore.kt` | `VaultKey`: a non-exportable HMAC key, in the secure hardware of phones that have it; about 250 ms of chained HMACs for each PIN |
| `LockState.kt`, `LockBook.kt` | What the page has said last, encrypted on disk: a push may start the process without the page. "Unlocked" is only in memory, so a new process is locked |
| `AwayClock.kt` | How long the app was left, also while the page is frozen. The camera or a file picker that Forta itself has opened does not count for two minutes |
| `LockWindow.kt` | `FLAG_SECURE` while locked; no picture in the recent apps (`setRecentsScreenshotEnabled`, before Android 13 `FLAG_SECURE` while paused); a plain view over the page from leaving until the page has decided whether to lock |
| `PushNames.kt` | Names for notifications: on disk without a PIN, with a PIN only in memory |
| `LockNotices.kt` | Takes names and text out of the notifications that are already there |

Backups are off for everybody (`allowBackup="false"`, `data_extraction_rules.xml`): before, a phone backup held the private
keys in plain text, and a vault without its Keystore key could not be opened on another phone anyway.

## Hidden chats

`src/shared/lib/hidden-chats/` keeps the list, `src/features/hidden-chats/` is what one does with it. "Hide chat" is in the
selection bar (long press, several at once), the menu of a chat in the list and the one of its info panel.

- **Whose list.** Per account and on this device only, in `secretStorage`: with a PIN in the vault. A list in the account
  data of Matrix would reach the other devices, and tell the server which chats are hidden. So there they stay in the list,
  and here they come back after signing out and in. The app says so.
- **Out of sight.** `sortedRooms` and `totalUnread` of the chat store come without them, and so does everything that lists,
  searches, counts, suggests, forwards or shares. `rooms` has all chats: whatever shows one of them asks `isOutOfSight()`.
  A new message leaves the chat hidden. The first load brings hidden chats like all others, and they are sorted out at the
  same place. While they are the only ones in a tab, it says that chats are loading, not that there are none.
- **Opening.** Only while `hiddenFolderOpen`, and that takes the PIN. `setActiveRoom()` asks `mayOpenChat()`, so a
  notification, a link, a call or the card of a person leads to the same question, which does not say why it comes. The
  card of a person does not ask by itself, it waits for "Message". The folder closes with the lock, with an ordinary chat or
  another account on the screen, and after a minute away (five without a PIN).
- **The way in.** The row "Hidden chats" appears when the list is pulled down at its top (`use-row-reveal.ts`, the mouse
  wheel does the same). With a secret code there is no row: the code is typed into the search, starts with `*` and goes to no
  server. Whoever forgets it uses Settings → PIN lock, where the button is there with and without hidden chats.
- **Notifications** say "New message" without name and text, or nothing, locked or not. Calls ring as "Forta Chat", and the
  name is there only while the folder is open.
- **Under the separate PIN** there is a list of its own. What the main PIN has hidden in this account does not exist there
  (`isAbsentChat()`): no row, no notification, no word. What is hidden there, the main PIN finds among its hidden chats.
- **Without a PIN** a hidden chat is what other apps call archived: out of the way, open to everybody who holds the device.
  Forta says so before the first one is hidden and in the folder. A second list named "Archive" would add only confusion.

## What is not encrypted

Said in the settings under "What the PIN protects": the message databases (Dexie: messages, chats, contacts), photos and
files in the cache, search data, AI chats, the names of the databases (they contain the addresses) and the payments that
are still open. The app does not show them without the PIN, but whoever gets at the internal storage reads them.

What it would take: a Dexie middleware (DBCore) that encrypts every record with the account's data key and leaves only the
index fields readable; the search index encrypted or kept in memory; the media cache encrypted file by file, also for the
native viewers, which read files by path; and a migration in the background, as crash-safe as the one of the vault, for
databases of hundreds of megabytes. The keys for it exist, and speed is not the obstacle: 50 messages decrypt in about
2 ms (Chromium, CPU slowed down four to six times). It is a project of its own because of the migration and the tests.

## Threat model

| Who | Can | Cannot |
|---|---|---|
| Finds or steals the phone, Forta locked | See that messages come (unless notifications are off), answer a call while Forta runs, try PINs: ten in the first hour, then one an hour | Read chats, names or keys, get around the lock with links, sharing, notifications, Back, a reload or a second tab |
| Has the unlocked phone and Forta open in the hand | Everything the open accounts can. Take a picture of the screen. Learn that there are hidden chats, unless a secret code is set, and that the chat with somebody is one of them: "Message" asks for the PIN only there | Open hidden chats, see the private key, change or remove the PIN without entering it |
| Knows only the PIN of the single account | Use that account | See the others or an entry about them inside Forta, nor the chats the main PIN has hidden in this one. Somebody who looks for it can still find traces: storage size in the system settings, their address on another device, a chat that "could not be opened" with somebody whose chat is hidden |
| Has a copy of the storage (backup of a rooted phone, forensic tool) | Read messages, contacts and media (see above), those of hidden chats too, and see how many accounts there have been. Read the keys themselves in a copy made before the PIN was set or before the start after that, and in a browser for long after | Open the keys, or see which chats are hidden: on Android the part from the Keystore is missing. From a computer or browser copy a 6-digit PIN can be tried out in about a minute on one graphics card, one with 10 letters and digits practically not |
| Has such a copy, the PIN of the single account and, for Android, the phone itself | Also open the record of that account, and read there which chats (room IDs) the main PIN has hidden in it | Open the keys of the other accounts |
| Runs code as Forta or as root on that very phone | Read everything while it is open. Try all 6-digit PINs with the phone's Keystore: about three days. Open an old copy of the vault with the PIN it had then | |

Not covered: malware on an unlocked device, somebody who watches the PIN being typed, a hacked server, iOS notifications
(the Swift extension shows the names it has cached; there is no iOS build here to change it with).

A debug build of Capacitor writes plugin calls into the log. No PIN and no opened key crosses that bridge in clear, but a
debuggable build protects nothing anyway.

## A forgotten PIN

There is no way back in, and the app says so before the first PIN is set and has the user show that every key is saved
(`KeyCheckStep.vue`). "Forgot your PIN?" erases what Forta keeps on the device: on Android with
`clearApplicationUserData()`, which also removes the Keystore keys and notifications; the desktop app starts again and
deletes the data of the page before there is a window; a browser deletes what a page can reach. Then the user signs in again.
