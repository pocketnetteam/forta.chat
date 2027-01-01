# Architecture reference

Detail reference for [AGENTS.md](../../AGENTS.md). See also [local-first-architecture.md](../local-first-architecture.md), [architecture-data-flow.md](../architecture-data-flow.md), [webrtc-architecture.md](../webrtc-architecture.md).

## Pattern overview

- Vertical feature slicing (FSD): each feature owns UI, business logic, and data access
- Single source of truth: Dexie IndexedDB (local-first)
- Reactive data binding through Vue 3 Composition API + Pinia stores
- Async operations deferred to background (sync engine, decryption worker)
- Matrix protocol for decentralized chat with E2E encryption

## Layers

### `src/app/`
- Purpose: bootstrap, route setup, global initialization, theme/locale setup
- Contains: `App.vue`, `providers/` (Pinia, router, theme), `model/` (boot status); entry script `src/main.ts`
- Depends on all other layers; used by `index.html` (`#app` mount)

### `src/pages/`
- Purpose: route containers that assemble features + layouts
- Contains: `ChatPage.vue`, `LoginPage.vue`, `RegisterPage.vue`, `WelcomePage.vue`, `ProfilePage.vue`, `ProfileEditPage.vue`, `DownloadPage.vue`, `AppsDownloadPage.vue`, `AppearancePage.vue` (`/settings/appearance`); settings hub is `widgets/sidebar/ui/SettingsPanel.vue`
- Depends on features, widgets, entities; used by Vue Router (`app/providers/router/`)

### `src/widgets/`
- Purpose: composed surfaces (sidebar, layouts, chat window, header)
- Contains: `ChatSidebar.vue` (+ sidebar panels), `ChatWindow.vue`, `MainLayout.vue`, `AuthLayout.vue`, `ChatMenu.vue`, `AppHeader.vue`, `TitleBar.vue`, `VoicePlayerBar.vue`
- Depends on features, shared UI, entities; used by pages

### `src/features/`
- Purpose: user-facing functionality with UI, state, composables
- Contains: `messaging/`, `auth/`, `contacts/`, `video-calls/`, `search/`, `invite/`, `user-management/`, `wallet/`, ...
- Structure per feature: `ui/` (components), `model/` (composables, stores), `index.ts` (barrel)
- Depends on entities, shared; used by pages, widgets, other features

### `src/entities/`
- Purpose: core domain logic, types, Pinia stores for entity data
- Contains: `auth/`, `chat/`, `user/`, `matrix/`, `channel/`, `call/`, `media/`, `theme/`, `locale/`, `tor/`, `proxy/`, `local-ai/`, `ai-chat/`
- Structure per entity: `model/` (stores, types), `lib/` (helpers), `index.ts`
- Depends on shared lib; used by features, app providers

### `src/shared/`
- Purpose: infrastructure, UI primitives, database, API clients, composables
- Depends on external libs only; used by all layers

### `src/test-utils/` (test support, not an FSD layer)
- Shared test helpers: domain factories (`makeMsg`, `makeRoom`, `makeUTXO`) and `node-llama-cpp-stub`; imported by `*.test.ts` only

### QR private-key login

- `features/qr-login/` lazily loads local QR generation and camera/image scanning. Entry points: the login page (`LoginForm.vue`) and the add-account modal (`AddAccountModal.vue`) get `ScanLoginQrModal`; Profile Edit (`UserEditForm.vue`, also embedded in the settings content panel) gets `AccountLoginQrModal`. The login QR encodes `private:<WIF>` from the active session; `entities/auth/lib/login-qr.ts` validates prefixed WIF/hex/mnemonic imports before the existing login/addAccount handles the session.
- No QR service or extra credential storage. The displayed canvas is cleared on close, account changes and background (document visibility + native App state); the scanner releases media tracks and destroys its worker on disposal. The **public** QR of an account, an invite link without a secret, belongs to `features/qr-connect/` (below). Device checks and the roadmap live in `docs/plans/2026-12-15-qr-login-roadmap.md`.

### QR connect: people, and Bastywin on a computer

- `features/qr-connect/` has "My QR code", the scanner, and what a QR code or a link from outside opens: the card of a person, a note about a code that is none of ours, the connection to Bastywin. `useQrConnectStore()` holds the stack of these screens (`show`, `back`, `close`); `QrConnectHost` shows the last one. They load on demand, the QR libraries only with "My QR code" and the scanner: nothing of them belongs into the start of the app.
- Ways in, all of them in the store: `openText(text)` for any text from outside (a picture, or the `forta:open-link` window event with a link as `detail`), `look(text | null)` for the camera, where a code counts once while it stays in view, and `openPerson(address)` / `openPairing(target)` for what `parse-invite-url.ts` has read already. `lib/classify-scan.ts` treats the text as hostile and drops keys and sign-in codes first.
- Opening shows a screen. Creating a chat, inviting, sending and following a foreign link wait for a tap. Only a private chat that is on the list already, and not hidden, opens by itself from the card (`model/use-person-chat.ts`): nobody else notices that.
- One of our links tapped in a chat goes through `openOwnLink()` (`shared/lib/open-link-request.ts`) and opens in the app. A pairing code that came in a message starts nothing: it is somebody else's computer.
- The camera belongs to `model/use-scanner.ts`; `qr-scanner` only decodes. It runs while the scanner is in view, the app in the foreground and no call is on. It asks for video **without audio**: only such a request gets the real camera from `NativeRTCProxy` on Android, any other one goes to the call engine.
- Before sign-in, or while an app lock is closed, the store holds what came in memory and opens it afterwards. The address of a person is public and also waits in localStorage (`REFERRAL_KEY`): signing up can take a restart. The PIN lock connects itself with `waitWhile()` in the setup of `App.vue`; the getter must read a ref.
- Android hands over the link an activity was started with again when the app comes back from Recents or is restored; `UsedLinkPolicy.kt` drops it in `MainActivity.onCreate`.
- The pairing format (`https://forta.chat/invite?ref=…&bw=1&pair=<code>`, `bastywin-pair*` texts) is agreed with the Bastywin side and lives only in `shared/lib/bastywin-pair/`. `model/pairing-session.ts` is one attempt: private chat → code through the outbox → the computer's answer in the same chat.
- **The code is a secret.** It exists in the closure of the session and in the outbox operation. `hidePairingCode` removes it where a text is decrypted (`matrix-crypto.ts`), so no message row, preview, quote, search or notification has it. Never put it into `view`, a log or a storage.
- The outbox operation carries `encryptedOnly` (waits for keys, never goes out plain) and `expiresAt` (gives the text up in time and removes the message). `entities/chat/lib/pairing-line.ts` turns the technical texts into system lines; "Connected to Bastywin" only in a chat where this account asked.
- Format, decisions and open stages: `docs/plans/2026-12-31-qr-connect-roadmap.md`.

## Data flow

- **Server state (Matrix):** Pinia stores in `entities/` (auth, chat, user, call, channel, ...) on top of the Dexie SSOT
- **UI state:** Composition API refs + reactive objects
- **Local storage:** theme, pinned/muted rooms and other settings via `useLocalStorage()` or direct keys
- **Secrets** (sessions with private keys, Matrix tokens, drafts, unsent queue, registration state, hidden chats): `secretStorage` / `useSecretStorage()` from `shared/lib/vault`, never `localStorage` directly. Without a PIN they are the same plain `localStorage` entries as before; with a PIN they live encrypted in the vault, and only the accounts the entered PIN opens exist for the app. The vault is first in a file of its own (`vault.json`; in a browser the database `forta-vault`) and in `localStorage` after it, because `localStorage` loses its last seconds when the app is killed: nothing that must survive a kill may be only there, and nothing that must survive a power cut may be only in `localStorage` or IndexedDB. See [pin-lock.md](../pin-lock.md)

## Key abstractions

### Local database (`shared/lib/local-db/`)
- `ChatDatabase` (Dexie schema), `MessageRepository`, `RoomRepository`, `UserRepository`, `SyncEngine`, `EventWriter`, `DecryptionWorker`, `ListenedRepository`
- Singleton per logged-in user; `initChatDb()` on login, `closeChatDb()` / `deleteChatDb()` on logout

### Repositories
- Encapsulate Dexie table access with domain-aware queries: `MessageRepository.createLocal()`, `RoomRepository.upsertRoom()`, `UserRepository.upsertUser()`
- IndexedDB runs the write transactions of a table one after another. Small changes of a chat row (unread count, read marks, history hole) go through `RoomRepository`, where they share the transaction that still waits for its turn (`patchRoom()`); a method that writes the same fields another way calls `closeBatch()` first, so the order of the calls stays
- Dexie reads row by row, one main-thread task per row, as soon as a query has `.filter()`, `.and()`, several `anyOf()` values or `.reverse()`. Many rows are read as plain ranges in pages and filtered in JavaScript (`RoomRepository.getAllRooms()`): with thousands of chats the other way kept every other read waiting for seconds at each start
- Reactive reads through `useLiveQuery()`

### EventWriter
- Parses and atomically writes Matrix events to Dexie: messages, reactions, edits, redactions, read receipts; transactional writes

### Opening a chat and history continuity
- Opening a room reads Dexie only: `MessageList` branches on a 1-row peek (`room-open-plan.ts`, `room-open-load.ts`); a room with no rows shows the messages `/sync` left in the SDK's memory and fills up once it is on screen (`use-history-pagination.ts` keeps asking while the list is too short to scroll). The network is awaited only when memory has nothing either, under an 8 s budget with "Retry", or for up to 2.5 s when the unread banner lies above those messages. A page of older history shows its newest 12 messages while the rest is still decrypted. A recent room shows its last liveQuery emission in the first frame (`chatStore` room snapshots).
- Dexie knows where its history has holes: a limited `/sync` (`Room.timelineReset`) marks `LocalRoom.gapToken` (+ `gapBeforeTs`, `gapAnchorTs`); `entities/chat/model/history-backfill.ts` pages `/messages` back in the background until the anchor. Scroll-up pages from `LocalRoom.paginationToken`, not SDK scrollback, so the SDK's in-memory timeline does not grow.
- After a start or a lost connection the server needs seconds to put its answer together (8 s for an account with thousands of chats after hours offline). A chat opened before that asks for its newest messages itself (`loadNewestMessages()`): one page, with what is new and, where few rows are stored, the older messages that fill the screen. More news than a page leave a hole, which is marked before they are stored; an unmarked one would never be closed. The SDK gets these messages with the answer, so what was read of them is reported to the server then (`readBeforeAnswer`).
- On a slow line everything that loads at the same time shares it, so the opened chat goes first (`shared/lib/network/open-chat-line.ts`): the page of messages its screen misses is asked for as soon as the stored rows are read (20 messages; the hole after hours offline before older history), then its own photos, voices and circles, each near the screen. Media that loads by itself (`download(…, { automatic: true })`) stops when another chat is opened; what the user tapped is never stopped or held back. In the backfill queue the opened chat starts at once, the running one goes on after it.
- An opening with stored history is all drawing. The list draws the newest screenful first and the other rows right after that picture (`use-first-picture.ts`; until then `isFirstPicture` is true, so wait for it before going to an older row). Nothing there may make the browser do the whole page again: a changed custom property on `<html>` restyles every element (`use-input-bar-height.ts` publishes only while the emoji panel is open), and `window.innerWidth` in a component that appears many times lays the page out each time (`useViewportSize()`).
- History loads parse only events Dexie lacks (`entities/chat/lib/timeline-parse-plan.ts`); one event classifier serves the parser and the plan. `loadRoomMessages` stays for rooms with no rows and list previews.
- Diagnostics: every build logs `[open]` lines per open — tap, steps and waits (keys, history page, decryption, store) with ids and times only (`shared/lib/open-trace.ts`). `localStorage["forta-chat:perf"]="1"` adds the `[room-open]` line with write/request counters; `scripts/device-e2e/measure-room-open.mjs` measures on a device. Plan: `docs/plans/2026-09-28-chat-open-local-first.md`.

### SyncEngine
- FIFO outbound queue with exponential backoff + jitter (up to 30s, then "failed")
- `processQueue()` runs after DB recovery; `setOnline(true/false)` pauses/resumes

### Matrix service (`entities/matrix/`)
- Wrapper around the Matrix SDK and E2E crypto: client service, per-room crypto instances, key management
- `decryptEvent()`, `encryptEvent()`, `getRoomMembers()`, `fetchEventContext()`
- E2E is Bastyon's Pcrypto (`matrix-crypto.ts`: secp256k1 + AES-SIV, AES-CBC for files), not Olm/Megolm; the SDK's Rust crypto is never initialised and the build replaces it with a throwing stub (`scripts/lib/vite-stub-rust-crypto.mjs`; the build fails if its WASM reaches a chunk)
- Text is encrypted and decrypted in `shared/lib/crypto-worker/`. In a private chat every message has its own key (it depends on the block height), so the key derivation (`shared-keys.ts`) decides how fast a history page becomes readable. The worker answers one text at a time: a message being sent first, then the open chat (`focusCryptoRoom()`), then the rest
- The SDK's IndexedDB sync store runs in a Web Worker where the WebView supports it (`sync-store-worker.ts`: probed once, falls back to the main thread; a failed probe is remembered per userAgent). Its reply with a large saved account is sent in parts of 50 chats, and the page unpacks each in a turn of its own (`sync-store-parts.ts`)
- A large `/sync` answer (the saved copy of the account at every start, a first load, a catch-up) reaches the SDK in slices of 5 chats, newest first, with pauses in which taps and database answers get their turn (`sync-slices.ts`); the saved copy also waits while an opened chat reads or stores its messages (`open-chat-first.ts`). Until it is through, `getRooms()` has only a part of the chats: ask `hasAllRooms()` before deciding anything from a chat that is missing. The list comes from Dexie seconds earlier, so a chat is often opened before the SDK has its room: whatever an opening needs it for waits with `waitForSdkRoom()`
- While the first `/sync` of an account runs (minutes on a very large one), sliding sync (MSC4186) brings the 30 newest chats within seconds, and then every message and call in any chat (`quick-start.ts`; what it knows of a chat: `quick-start-chat.ts`). The SDK gets them as small `/sync` answers, between two parts of the real one. `initialSyncStatus` becomes `degraded`, and the chats can be opened and written in; `chatsReady` stays false, so ask `isRoomLive()` whether events of a chat are news, and `isChatsReady() && hasAllRooms()` whether a missing chat is really missing. Nothing of it is saved: the normal sync goes on from its own token. Its first answer completes the account, and `merge()` leaves out what these chats already have (messages, older state, read messages). Sliding sync goes on until the second answer has caught up (`synced()`), so there is no moment in which a message waits or a call does not ring. Groups under 50 members come with all members and keys, or a message sent now could not be read by everybody; of a larger one `members` has only who wrote lately, until `/sync` brings the others. Until then, too, `rooms` of the chat store has only these chats; `sortedRooms` and `dexieRoomMap` also have what the phone has stored
- Room members: `ensureRoomMembers()` (`ensure-room-members.ts`) before encryption decisions; peer keys for several rooms are fetched in one batch via `chatStore.preloadRoomKeys()`. `lazyLoadMembers` stays `false` (plan `docs/plans/2026-10-03-initial-sync-lazy-members.md`, phase II cancelled)

### 1:1 chats (`features/contacts/model/direct-room.ts`)

- The one place that finds or makes the private chat with an address (`getOrCreateRoom` in `use-contacts.ts` goes through it). A chat counts by its members: exactly these two accounts, not public.
- The alias of a 1:1 chat (`tetatetid`) proves nothing. Only the first 7 characters of an address count in it, so a look-alike address shares it, and anybody can compute it and put a room of their own there. A room found by alias is checked, and left at once when it is not that chat.
- After a start the SDK gets its chats in slices. Until `hasAllRooms()` a missing chat means "not loaded yet": `waitForDirectRooms` waits, and no alias is freed before.

### Vendored Pocketnet SDK (`public/js/lib/client/sdk.js`)
- Loaded as a classic `<script>`, not bundled; edited in place. Mark each local change with a `Forta Chat:` comment and cover it in `src/app/providers/initializers/__tests__/sdk-*.test.ts` (sdk.js runs in a `vm` sandbox there).
- `userInfo.load(addresses, light, update)` always sends `getuserprofile` in the short form (`[addresses, "1"]`), own profile included. The full form only adds `subscribes[]` / `subscribers[]` / `blocking[]` / `content`, which the chat never reads and which grow with the account's audience. The short form still carries every field the UserInfo transaction re-publishes on a profile edit (`a`, `s`, `l`, `b`, `r`, `k`), plus `reputation` and the `*_count` fields. `light` now selects only the cache: `userInfoFull` (10 min TTL, `userInfoFullFB` offline fallback) for the logged-in account, `userInfoLight` (~14 days) for peers. Subscriptions and blocks have their own SDK loaders (`getusersubscribes`, `self.blocking`) if they are ever needed.

### Pinia stores
- `useAuthStore()` (auth, sessions, Matrix init), `useChatStore()` (rooms, active room, metadata), `useUserStore()`, `useCallStore()` (WebRTC), `useChannelStore()`, `useThemeStore()`, `useLocaleStore()`, `useTorStore()`, `useMediaStore()`, local-ai and ai-chat stores

### PKOIN payments (`src/features/wallet/`)
- One confirmed intent to pay leads to at most one payment. `useWallet().sendTransfer` is the only place that pays somebody. It stores the signed transaction before it is broadcast, in a database of its own (`lib/payment-db.ts`, `forta-payments`): that is no cache and outlives a sign-out.
- States: `unanswered` (nobody can tell: only the same bytes go out again, no new payment to this person, its coins are set aside), `sent`, and `released` (refused, or unknown to the nodes for an hour: a new transaction may replace it). All transactions signed for one payment spend the same `coin`, so the chain can take only one of them.
- The broadcast goes through `callGatewayOnce()`. `Api.rpc` and `callPocketnetRpc()` repeat a call on other nodes and report only the last answer, so a refusal could hide that an earlier node has taken the payment.
- The chat message about a payment has the ID of the payment as its `clientId` (`features/messaging/model/transfer-message.ts`), so there is only one. The signed transaction is never logged; log lines hold the start of the transaction ID, state and time.

### Calls (`src/features/video-calls/model/`)
- `useCallService()` in `call-service.ts` is a facade over `call-outgoing`, `call-incoming`, `call-answer`, `call-media`; event wiring in `call-events`, timers in `call-timers`, the single exit in `finalize-call`.
- One owner per call resource, keyed by `callId`: the JS exit (`finalizeCall`), the native exit (`CallTeardown`), the ringer (`IncomingRinger`), the Telecom slot, and the audio routing (`AudioRouter` owner, `AudioRouterOwnership`). A late action for another call is dropped, not applied.
- Camera toggles use the muted state returned by the SDK. Android pairs each acknowledgement with the initiating call and request. The SDK patch in `patches/` handles camera acquisition retries and negotiation during an established call.
- One incoming setup runs at a time (`call-incoming.ts`): a second invite waits for it and is then judged like any other — busy if that call took the slot, ringing if it came to nothing. A late step of an ended call (catch of a placement or an answer, an expired invite) leaves a call that took the slot meanwhile alone.
- Source-contract tests read `call-*.ts` and the Kotlin sources as text: moving code means updating them (see `call-service.test.ts`, `android/app/src/test/.../*ContractTest.kt`).
- Call-service tests sit next to the module they cover (`call-outgoing`, `call-incoming`, `call-answer`, `call-audio-routing`, `call-events`, `call-media`, `call-service` `.test.ts`). They share one mock set, `call-service.harness.ts`: import it before anything else (its `vi.mock` calls must register before a test imports `./call-service`) and run `resetCallServiceHarness` in `beforeEach`.

## Entry points

- `src/main.ts`: mounts `#app`, Buffer polyfill, boot errors
- `setupApp()`: creates the Vue app, AppLoading, `passLock()` (makes up for what a kill took back from `localStorage`; with a PIN: the lock screen, before anything of an account is read), `setupProviders()`, boot timeout
- `src/app/App.vue`: root after router ready

## Error handling

- Boot errors: AppLoading stays mounted with error UI and retry
- SyncEngine failures: operations marked "failed", user sees the error on the message and can retry
- Decryption failures: message shows as "[encrypted]", DecryptionWorker retries on network recovery
- Matrix SDK errors: logged, operation fails gracefully, store state reflects the error
- Boot events via `bootStatus.setStep()` / `bootStatus.setError()`; operations logged with `[Module]` prefix

## Cross-cutting concerns

- **Auth:** `useAuthStore().login()` derives Matrix credentials from the private key; `authStore.matrixReady` gates all chat operations; the SDK is initialized after login and destroyed on logout
- **PIN lock:** `features/app-lock`, `shared/lib/app-lock`, Android `plugins/applock`, `electron/lock-ticket.cjs` and `storage-renewal.cjs`; see [pin-lock.md](../pin-lock.md). It hides everything on `<body>`, dialogs included, except what carries `data-lock-layer` (lock screen, calls). What does not go through the screen has to ask: a new way into a chat `canOpenChats()` in `App.vue`; a new notification or call screen `chatPrivacy()` / `nameToShow()`, in Kotlin `LockState`; a new secret goes into `secret-storage.ts`
- **Hidden chats:** `shared/lib/hidden-chats`, `features/hidden-chats`; see [pin-lock.md](../pin-lock.md#hidden-chats). Lists, search, counters and pickers take `sortedRooms` of the chat store, which comes without them. Whatever looks into `rooms` and shows a chat asks `isOutOfSight()` first. A chat is opened only through `setActiveRoom()`, which asks for the PIN when it is a hidden one
- **Encryption:** per-room `Pcrypto` instance after Matrix sync; outbound encrypted in `SyncEngine` via `getRoomCrypto()`, inbound decrypted in `EventWriter`; `DecryptionWorker` retries with backoff
- **Offline sync:** `SyncEngine.setOnline()` follows network state; inbound events queue in the SDK; `useLiveQuery()` reads from Dexie; the app catches up on reconnect without an explicit trigger
- **Reactivity:** Dexie triggers `useLiveQuery()`; Pinia stores expose computed refs; example `const messages = useLiveQuery(() => getChatDb().messages.findByRoom(roomId))`
- **Mobile layout / soft keyboard:** WebViews do not shrink for the IME (`Keyboard.resize: 'none'` on iOS; Android edge-to-edge + `WindowInsetsCompat.CONSUMED`). Insets are published as CSS vars; `.safe-bottom` / `.safe-y` / `.safe-all` pad only the blocks that hold a text field (`max(--app-bottom-inset, --safe-area-inset-bottom)`). Android: `MainActivity.injectAllCssVars` is the primary writer of `--app-bottom-inset` / `--keyboardheight`; iOS + Android VV cross-check: `useKeyboardInsets()` in `src/shared/lib/keyboard/`. Programmatic IME open/close goes through the same module (`requestFocus` / `releaseFocus` / `shouldAutofocus` policy 1A — no autofocus on overlay search on native/mobile). `.pb-safe` stays keyboard-free (call chrome, sheets without fields). Do not combine native content padding with CSS lift. Root shell stays `position: fixed; inset: 0`. Safe-area CSS custom properties for Capacitor; `is-electron` / `is-electron-mac` for drag regions
- **Platform flags:** `isNative` (Capacitor), `isElectron`; Electron uses a Service Worker transport proxy for Matrix sync; native has Tor daemon, status bar, keyboard height, push notifications, share target
