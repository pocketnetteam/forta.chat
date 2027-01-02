import {
  createAppInitializer,
  PocketnetInstanceConfigurator
} from "@/app/providers";
import { PocketnetInstance } from "@/app/providers/chat-scripts/config/pocketnetinstance";
import { blockchainWs } from "@/shared/lib/blockchain-ws";
import { useChatStore } from "@/entities/chat";
import { useUserStore, type User } from "@/entities/user/model";
import { feedProfileToUser } from "@/entities/user/lib/feed-profile";
import { useCallStore } from "@/entities/call/model/call-store";
import { useChannelStore } from "@/entities/channel/model/channel-store";
import { useLocalAiStore } from "@/entities/local-ai";
import { useAiChatStore } from "@/entities/ai-chat";
import {
  getMatrixClientService,
  resetMatrixClientService,
  MatrixKit,
  Pcrypto,
} from "@/entities/matrix";
import { deleteFirstSyncAnswers } from "@/entities/matrix/model/first-sync-store";
import type { UserWithPrivateKeys } from "@/entities/matrix/model/matrix-crypto";
import { clearCachedMatrixSession } from "@/entities/matrix/model/matrix-session-cache";
import { useCallService } from "@/features/video-calls/model/call-service";
import { getmatrixid } from "@/shared/lib/matrix/functions";
import { looksLikeProperName } from "@/entities/chat/lib/chat-helpers";
import { initChatDb, deleteChatDb, closeChatDb } from "@/shared/lib/local-db";
import { initMediaCache, clearMediaCache, closeMediaCache } from "@/shared/lib/media-cache";
import { clearAllDrafts } from "@/shared/lib/drafts";
import { clearQueue } from "@/shared/lib/offline-queue";
import { deleteLegacyCache } from "@/shared/lib/cache/chat-cache";
import { clearAccountLocalStorage } from "@/shared/lib/clear-account-storage";
import { bindHiddenChats, withoutHiddenChats } from "@/shared/lib/hidden-chats";
import { isNative } from "@/shared/lib/platform";
import { interopLog } from "@/shared/lib/interop";
import { isNetworkSwitch, onConnectivityChange, useConnectivity } from "@/shared/lib/connectivity";
import { useSecretStorage } from "@/shared/lib/browser";
import { appLocked } from "@/shared/lib/app-lock";
import { currentVault, touchVault, vaultRevision } from "@/shared/lib/vault";
import { tRaw } from "@/shared/lib/i18n";
import { convertToHexString } from "@/shared/lib/convert-to-hex-string";
import { mergeObjects } from "@/shared/lib/merge-objects";

import { useAsyncOperation } from "@/shared/use";
import { bootStatus } from "@/app/model/boot-status";
import { withTimeout } from "@/shared/lib/with-timeout";
import { defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";

import type { AuthData, UserData } from "./types";
import { SessionManager, type StoredSession } from "./session-manager";
import { BackgroundSyncManager } from "./background-sync";

import {
  getAddressFromPubKey,
  PollTimer,
  ProxyRotator,
  fetchCaptchaWithProxyFallback,
  saveMnemonic,
  loadMnemonic,
  clearMnemonic,
  syncProfileToMatrix,
  syncDisplayNameAfterInit,
  readSelfProfile,
  writeSelfProfile,
  writeSelfCryptoIdentity,
  resolveCryptoUsersInfo,
  clearSelfProfile,
  mergeSelfProfileWithRemote,
  resolveKeyRepublishAction,
  countCachedKeys,
  countPublishedKeys,
  REQUIRED_ENCRYPTION_KEYS,
  createBackoffRetry,
} from "../lib";
import { connectMatrixWithRetry } from "../lib/connect-matrix-with-retry";
import { runDeleteAccount, type DeleteAccountStep } from "../lib/delete-account";
import { collectSenderNames } from "../lib/sender-names";
import { removePeertubeAccount } from "@/shared/lib/peertube/remove-peertube-account";
import { logCatch } from "@/shared/lib/log-catch";
import { armMatrixReconnect, matrixReconnectDelayMs, onForeground } from "../lib/matrix-reconnect";
import { createKeyPair } from "./key-pair";
import { generateEncryptionKeys, clearEncryptionKeysCache } from "./encryption-keys";

const NAMESPACE = "auth";

/** Hex-encode a string: each char → 2-digit hex of its char code.
 *  Matches bastyon-chat/src/application/functions.js hexEncode() */
function hexEncode(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    let ch = text.charCodeAt(i);
    if (ch > 0xff) ch -= 0x350;
    let hex = ch.toString(16);
    while (hex.length < 2) hex = "0" + hex;
    result += hex;
  }
  return result;
}

/** Derive Matrix credentials matching original bastyon-chat:
 *  - username = hexEncode(address).toLowerCase()  (address stored hex-encoded in original)
 *  - password = SHA256(SHA256(Buffer.from(privateKey)))  (UTF-8 encoding, NOT "hex") */
function deriveMatrixCredentials(address: string, privateKey: string) {
  const passwordHash = bitcoin.crypto
    .sha256(bitcoin.crypto.sha256(Buffer.from(privateKey)))
    .toString("hex");
  return {
    username: hexEncode(address).toLowerCase(),
    password: passwordHash,
    address,
  };
}

/** Hex-decode a string: reverse of hexEncode.
 *  Matches bastyon-chat/src/application/functions.js hexDecode() */
function hexDecode(hex: string): string {
  let result = "";
  for (let i = 2; i <= hex.length; i += 2) {
    let ch = parseInt(hex.substring(i - 2, i), 16);
    if (ch >= 128) ch += 0x350;
    result += String.fromCharCode(ch);
  }
  return result;
}

let _onSyncStatusCallback: ((state: string, info?: { fromCache?: boolean }) => void) | null = null;

/** Extract a numeric error code from various error shapes returned by the SDK/RPC layer.
 *  The Actions system wraps errors differently — this covers common patterns:
 *  - Direct code property: { code: 18 }
 *  - Nested: { error: { code: 18 } }
 *  - String error code: "18" */
function extractErrorCode(err: unknown): number | null {
  if (err == null) return null;
  if (typeof err === "number") return err;
  if (typeof err === "string") { const n = parseInt(err, 10); return isNaN(n) ? null : n; }
  if (typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (typeof e.code === "number") return e.code;
    if (typeof e.code === "string") { const n = parseInt(e.code, 10); return isNaN(n) ? null : n; }
    if (e.error && typeof e.error === "object") return extractErrorCode(e.error);
  }
  return null;
}

export type RegistrationPhase = 'init' | 'broadcasting' | 'confirming' | 'done' | 'error';

// Store-level references for cleanup on logout
//
// _connectivityUnsub: unified subscription to onConnectivityChange (which
// fans in @capacitor/network on native + window.online/offline on web).
// Replaces the previous raw window.online/offline listeners — those alone
// did not fire reliably on Android WebView after device sleep+wake, leaving
// the SyncEngine stuck offline forever (#705, #496).
let _connectivityUnsub: (() => void) | null = null;
let _appStateHandle: { remove: () => Promise<void> } | null = null;
// _matrixReconnectUnsub: armed while a Matrix start has failed (e.g. the app
// launched without network); retries initMatrix() when the network or the app
// comes back. See armMatrixReconnectAfterFailure.
let _matrixReconnectUnsub: (() => void) | null = null;
/** Failed Matrix starts in a row, for the growing pause between them. */
let _matrixStartFailures = 0;
function stopMatrixReconnect(): void {
  if (_matrixReconnectUnsub) { _matrixReconnectUnsub(); _matrixReconnectUnsub = null; }
}
let _blockHeightInterval: ReturnType<typeof setInterval> | null = null;
// Peer-keys recheck after member events: rooms collected over one window,
// then rechecked together (see onMembership).
const _peerKeysRecheckRooms = new Set<string>();
let _peerKeysRecheckTimer: ReturnType<typeof setTimeout> | null = null;
function clearPeerKeysRecheck(): void {
  if (_peerKeysRecheckTimer) { clearTimeout(_peerKeysRecheckTimer); _peerKeysRecheckTimer = null; }
  _peerKeysRecheckRooms.clear();
}

/** Trigger an immediate registration poll iteration. Set inside
 *  `startRegistrationPoll`, cleared inside `stopRegistrationPoll`.
 *  Called from the blockchain-ws block/transaction handlers so that an
 *  incoming PKOIN or new block fast-forwards Phase 1/2 without waiting
 *  for the exponential-backoff timer to fire. Best-effort: a no-op when
 *  no poll is currently active. */
let _registrationPollKick: (() => void) | null = null;

/** Node that emitted the most recent blockchain-ws "transaction" event for
 *  the active address. Passed as a first-attempt pin to checkUnspents —
 *  that node has already indexed the incoming tx, working around node-to-node
 *  replication lag where a round-robined RPC can still see an empty
 *  txunspent right after the WS event fires ("сервер до сих пор отдает
 *  пустые unspents"). checkUnspents falls back to normal failover on a miss,
 *  so a stale hint here cannot strand the registration poll. */
let _lastTxNodeHint: string | null = null;

/** Debounce wallet.refresh() from blockchain-ws block/tx floods so a proxy
 *  outage does not stampede getaddressinfo/ping on every reconnect event. */
const WALLET_REFRESH_DEBOUNCE_MS = 8_000;
let _walletRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let _walletRefreshInFlight = false;

function scheduleWalletRefreshFromChain(): void {
  if (_walletRefreshInFlight) return;
  if (_walletRefreshTimer !== null) return;
  _walletRefreshTimer = setTimeout(() => {
    _walletRefreshTimer = null;
    _walletRefreshInFlight = true;
    import("@/features/wallet/model/wallet-store")
      .then(({ useWalletStore }) => useWalletStore().refresh())
      .catch(() => { /* wallet not ready — ignore */ })
      .finally(() => {
        _walletRefreshInFlight = false;
      });
  }, WALLET_REFRESH_DEBOUNCE_MS);
}

function clearWalletRefreshSchedule(): void {
  if (_walletRefreshTimer !== null) {
    clearTimeout(_walletRefreshTimer);
    _walletRefreshTimer = null;
  }
  _walletRefreshInFlight = false;
}

export const useAuthStore = defineStore(NAMESPACE, () => {
  const sessionManager = new SessionManager();
  const backgroundSyncManager = new BackgroundSyncManager();

  /** Chain tip (block height) from getnodeinfo polls and WS `new block`;
   *  0 until the first report. Only moves forward. */
  const blockHeight = ref(0);
  const noteBlockHeight = (height: number) => {
    if (height > blockHeight.value) blockHeight.value = height;
  };

  // Reactive session list + active account
  const sessions = ref<StoredSession[]>(sessionManager.getSessions());
  const activeAddress = ref<string | null>(sessionManager.getActiveAddress());

  // Current account credentials (derived from active session)
  const address = computed(() => {
    void vaultRevision.value;
    const s = activeAddress.value ? sessionManager.getSession(activeAddress.value) : null;
    return s?.address ?? null;
  });
  watch(address, bindHiddenChats, { immediate: true, flush: "sync" });
  /** Null also while the app is locked with a PIN. */
  const privateKey = computed(() => {
    void vaultRevision.value;
    const s = activeAddress.value ? sessionManager.getSession(activeAddress.value) : null;
    return s?.privateKey || null;
  });

  // Multi-account computed helpers
  const isMultiAccount = computed(() => sessions.value.length > 1);
  const inactiveAccounts = computed(() =>
    sessions.value.filter(s => s.address !== activeAddress.value)
  );

  const appInitializer = createAppInitializer();
  const userInfo = ref<UserData>();

  // Registration state
  const regMnemonic = ref<string | null>(null);
  const regAddress = ref<string | null>(null);
  const regPrivateKeyHex = ref<string | null>(null);
  const regProxyId = ref<string | null>(null);
  const regCaptchaId = ref<string | null>(null);
  const regCaptchaDone = ref(false);

  // Post-registration: account pending blockchain confirmation (persisted in LS)
  const { setLSValue: setLSRegPending, value: LSRegPending } =
    useSecretStorage<boolean>("registration_pending", false);
  const registrationPending = ref(LSRegPending);

  // WEE-35: set when login finds an EXISTING on-chain account that lacks
  // Forta's 12 encryption keys — i.e. it was registered outside Forta, almost
  // certainly via Bastyon. Feeds the dual-install warning (see bastyon-warning).
  const likelyBastyonUser = ref(false);
  let registrationPollTimer: ReturnType<typeof setTimeout> | null = null;

  // Monotonic token identifying the current poll loop. `startRegistrationPoll`
  // is called from 4 places (register, retryRegistrationWithNewName,
  // retryRegistration, resumeRegistrationPoll on app reload) and
  // `registrationPollTimer` is only assigned once the FIRST poll() tick
  // finishes (inside schedulePoll) — so a second start during that window
  // (e.g. App.vue's onMounted resume racing a fresh register()) slipped past
  // the `registrationPollTimer` reentrancy check and spun up a second,
  // independent poll loop. Both loops then broadcast the same UserInfo action
  // for the same address concurrently, and the Actions SDK's collision guard
  // rejects one of them ("actions_collision" / "did not produce a
  // transaction"). Every poll() closure captures the generation active when
  // it was created and bails before broadcasting if a newer loop has since
  // started.
  let registrationPollGeneration = 0;

  // Tracks active (non-backgrounded) time for the registration poll so
  // Android/Capacitor WebView throttling does not "charge" background time
  // against the 30-min timeout budget. Reset on retryRegistration().
  let pollTimer: PollTimer | null = null;
  // Public attempt counter for RegistrationStepper UI so users see real
  // progress instead of an opaque animation.
  const registrationPollAttempt = ref(0);
  /** Active-time elapsed since poll start — drives the 10-min cancel button. */
  const registrationPollElapsedMs = ref(0);
  let registrationElapsedInterval: ReturnType<typeof setInterval> | null = null;
  let registrationVisibilityHandler: (() => void) | null = null;
  let registrationAppStateHandle: { remove: () => Promise<void> } | null = null;

  // Pending registration profile: stored until PKOIN arrives and UserInfo is broadcast
  type PendingRegProfile = { name: string; language: string; about: string; image?: string; encPublicKeys: string[] };
  const { setLSValue: setLSRegProfile, value: LSRegProfile } =
    useSecretStorage<PendingRegProfile | null>("registration_profile", null);
  const pendingRegProfile = ref(LSRegProfile);

  // Registration error: when UserInfo broadcast fails with code 18 (username taken/invalid)
  const registrationUsernameError = ref(false);

  // Generic registration error message: 'timeout' | 'network' | null
  const registrationErrorMessage = ref<string | null>(null);

  // Safety bounds for registration polling
  const REGISTRATION_POLL_TIMEOUT = 30 * 60 * 1000;  // 30 minutes total
  const REGISTRATION_CANCEL_AFTER_MS = 10 * 60 * 1000; // 10 minutes active time → show cancel
  const RPC_CALL_TIMEOUT = 15_000;                    // 15s per RPC call
  const MAX_CONSECUTIVE_ERRORS = 5;                   // show error after 5 failures in a row

  const canCancelRegistration = computed(() => {
    if (!registrationPending.value) return false;
    if (registrationPollElapsedMs.value < REGISTRATION_CANCEL_AFTER_MS) return false;
    const phase = registrationPhase.value;
    return phase === "init" || phase === "broadcasting" || phase === "confirming";
  });

  // Node that processed the sendrawtransaction during registration —
  // used as fnode for getuserstate to avoid stale cache on a different node
  let registrationFnode: string | null = null;

  // Registration phase for stepper UI (persisted in LS for reload resilience)
  const { setLSValue: setLSRegPhase, value: LSRegPhase } =
    useSecretStorage<RegistrationPhase>('registration_phase', 'init');
  const registrationPhase = ref<RegistrationPhase>(LSRegPhase);

  const setRegistrationPhase = (phase: RegistrationPhase) => {
    registrationPhase.value = phase;
    setLSRegPhase(phase);
  };

  const setPendingRegProfile = (val: PendingRegProfile | null) => {
    pendingRegProfile.value = val;
    setLSRegProfile(val);
  };

  // Matrix-related state
  const matrixReady = ref(false);
  const matrixError = ref<string | null>(null);
  const matrixKit = shallowRef<MatrixKit | null>(null);
  const pcrypto = shallowRef<Pcrypto | null>(null);

  /** Signed in. Locking the app takes the key away, not the account. */
  const isAuthenticated = computed(() => !!address.value && (!!privateKey.value || appLocked.value));

  watch(registrationPending, (pending) => {
    if (!pending && appLocked.value) forgetKeysWhileLocked();
  });

  /** Sync reactive state from SessionManager (after any mutation) */
  const syncSessionsFromStorage = () => {
    sessions.value = sessionManager.getSessions();
    activeAddress.value = sessionManager.getActiveAddress();
  };

  /** A new account counts only once it is on disk; without a PIN it is at once.
   *  False: it could not be written, and nothing of it stays. */
  const keepNewSession = async (addr: string): Promise<boolean> => {
    try {
      await sessionManager.saved();
      return true;
    } catch {
      sessionManager.removeSession(addr);
      syncSessionsFromStorage();
      return false;
    }
  };

  /** With a PIN, signing out is over when it is on disk: a kill before that would
   *  bring the account back. If it cannot be written, the lock tells the user. */
  const sessionsSaved = (): Promise<void> =>
    withTimeout(sessionManager.saved(), 5000, "Saving the accounts").catch(logCatch("[auth] Sign-out"));

  /** Legacy compat setter — uses SessionManager internally */
  const setAuthData = (authData: AuthData) => {
    if (authData.address && authData.privateKey) {
      if (!sessionManager.getSession(authData.address)) {
        sessionManager.addSession(authData.address, authData.privateKey);
      }
      sessionManager.setActive(authData.address);
    }
    syncSessionsFromStorage();
  };

  /** The lock screen goes up over the running app: the private keys leave
   *  memory. Matrix goes on with its token and the message keys it has, so
   *  messages and calls still arrive. */
  const forgetKeysWhileLocked = () => {
    // A registration signs with the key for minutes after it was started.
    if (registrationPending.value) return;
    currentVault()?.veil();
    touchVault();
    clearEncryptionKeysCache();
    syncSessionsFromStorage();
  };

  /** The PIN brought the keys back: start what could not start without them. */
  const resumeAfterUnlock = () => {
    touchVault();
    syncSessionsFromStorage();
    if (!privateKey.value || registrationPending.value) return;
    blockchainWs.resume();
    if (!userInfo.value) void fetchUserInfo();
    if (!matrixReady.value) void initMatrix();
  };

  const setUserInfo = (info: UserData) => {
    userInfo.value = info;
  };

  const { execute: editUserData, isLoading: isEditingUserData } =
    useAsyncOperation(async (userData: UserData) => {
      // Snapshot the active address before the RPC so a logout that happens
      // during the broadcast cannot misroute the cache write into another
      // account.
      const editAddress = address.value!;
      const merged = mergeObjects(userInfo.value!, userData);
      const result = await appInitializer.editUserData({
        address: editAddress,
        userData: merged
      });

      if (result?.success === true && address.value === editAddress) {
        // Persist the just-saved profile so it survives Pocketnet RPC
        // returning the *pre-edit* name on the next boot — root cause of
        // WEE-26 / forta-bugs#596, #580.
        const prev = readSelfProfile(editAddress);
        writeSelfProfile({
          address: editAddress,
          name: merged.name ?? "",
          about: merged.about ?? "",
          image: merged.image ?? "",
          site: merged.site ?? "",
          language: merged.language ?? "",
          localEditedAt: Date.now(),
          syncedAt: prev?.syncedAt ?? 0,
        });
        // Reflect the new values in in-memory userInfo immediately so the
        // form (and any other consumer) shows the saved name without
        // waiting for a fresh fetchUserInfo to settle.
        setUserInfo(merged);
      }

      // Best-effort Matrix profile sync — ensures peers see the user's chosen
      // nickname + avatar instead of a truncated wallet address. Pocketnet
      // remains the authoritative source.
      //
      // Fire-and-forget: keeping it inside the await would extend the visible
      // "Saving..." state by however long fetch + uploadContent + setAvatar
      // take on the Matrix homeserver (potentially many seconds over Tor).
      // The helper swallows its own errors; .catch is here only so an
      // unexpected throw doesn't bubble up as an unhandled rejection.
      if (result?.success === true && matrixReady.value) {
        // No `clearAvatar` flag: an empty `userData.image` here means the
        // avatar simply wasn't loaded into the edit form (or Pocketnet hasn't
        // propagated it yet), not that the user removed it. syncProfileToMatrix
        // therefore leaves the existing Matrix avatar untouched rather than
        // wiping it — root cause of WEE-77 / forta-bugs#954, #943, #976. A
        // real "remove avatar" action would pass clearAvatar: true.
        void syncProfileToMatrix(getMatrixClientService(), {
          name: userData.name,
          image: userData.image,
        }).catch((e) => console.warn("[auth] Matrix profile sync failed:", e));
      }

      return result;
    });

  // Reentrancy guard for initMatrix (WEE-XX): register()'s background
  // completeLoginNetwork() and onRegistrationConfirmed() can both decide to
  // call initMatrix() around the same time — completeLoginNetwork() runs
  // fire-and-forget while startRegistrationPoll() is already ticking, and
  // onRegistrationConfirmed() calls initMatrix() again whenever matrixReady
  // is still false when the blockchain confirms. Without dedup, two
  // concurrent calls would each create a fresh MatrixKit/Pcrypto instance,
  // double-wire Matrix event handlers, and race on the shared matrixKit ref.
  let _initMatrixPromise: Promise<void> | null = null;
  /** Bumped by logout and account switch: a start still waiting for the server
   *  belongs to the previous account and must not touch the next one. */
  let _matrixSession = 0;
  const initMatrix = (): Promise<void> => {
    if (_initMatrixPromise) return _initMatrixPromise;
    const run: Promise<void> = initMatrixInner().finally(() => {
      if (_initMatrixPromise === run) _initMatrixPromise = null;
    });
    _initMatrixPromise = run;
    return run;
  };
  const abandonMatrixStart = () => {
    _matrixSession++;
    _initMatrixPromise = null;
  };

  /** A failed start is otherwise final: the chat list has already rendered
   *  from Dexie and the boot screen is gone, so an app launched offline stayed
   *  without Matrix until it was restarted. */
  const armMatrixReconnectAfterFailure = (startedOffline: boolean) => {
    stopMatrixReconnect();
    _matrixStartFailures += 1;
    // Signed out while the start was failing: logout already tore down.
    if (!address.value || !privateKey.value) return;
    _matrixReconnectUnsub = armMatrixReconnect(
      { onConnectivityChange, onForeground },
      {
        canRetry: () => !matrixReady.value && !_initMatrixPromise && !!address.value && !!privateKey.value,
        retry: () => {
          console.info("[auth] network or app is back, retrying the Matrix start");
          void initMatrix();
        },
        // The network came back while this start was still failing: its
        // transition has already been reported, so retry soon. Otherwise the
        // server was unreachable and no event will tell when it is back.
        retryAfterMs: startedOffline && _matrixStartFailures === 1 && useConnectivity().isOnline.value
          ? 2_000
          : matrixReconnectDelayMs(_matrixStartFailures),
      },
    );
  };

  /** Push the Pocketnet name to the Matrix displayname (no-op until both the
   *  profile and Matrix are there; the helper skips an unchanged name). */
  const syncOwnDisplayNameToMatrix = () => {
    if (!matrixReady.value || !address.value || !userInfo.value?.name) return;
    void syncDisplayNameAfterInit(getMatrixClientService(), {
      userId: address.value,
      name: userInfo.value.name,
    });
  };

  /** True when an earlier session cached this account's own profile with its
   *  encryption keys and numeric id — enough for room crypto to resolve the
   *  own participant offline, so Matrix can start without waiting for the
   *  Bastyon proxy. Without it the profile must load first. */
  const hasCachedOwnProfile = (): boolean => {
    if (!address.value) return false;
    const cached = readSelfProfile(address.value);
    return !!cached?.keys && cached.keys.length >= REQUIRED_ENCRYPTION_KEYS && cached.id != null;
  };

  /** Initialize Matrix client, kit and crypto after login */
  const initMatrixInner = async () => {
    // Locked: resumeAfterUnlock() starts it.
    if (appLocked.value && address.value && !privateKey.value) return;
    if (!address.value || !privateKey.value) {
      console.warn("[auth] initMatrix skipped: no credentials");
      matrixError.value = "No credentials";
      return;
    }

    const startedOffline = !useConnectivity().isOnline.value;
    const session = _matrixSession;
    const abandoned = () => session !== _matrixSession;
    matrixReady.value = false;
    matrixError.value = "Initializing...";

    try {
      if (typeof bitcoin === "undefined") {
        throw new Error("bitcoin global not found — SDK scripts may not have loaded");
      }

      const matrixService = getMatrixClientService();
      matrixError.value = "Deriving credentials...";

      // Step 3: Derive credentials
      const credentials = deriveMatrixCredentials(address.value, privateKey.value);
      matrixService.setCredentials(credentials);

      matrixError.value = "Creating MatrixKit...";
      matrixKit.value = new MatrixKit(matrixService);

      matrixError.value = "Generating encryption keys...";
      const encKeys = generateEncryptionKeys(privateKey.value);

      // Step 6: Init Pcrypto
      matrixError.value = "Initializing Pcrypto...";
      const cryptoInstance = new Pcrypto();
      const hexAddr = hexEncode(address.value);
      const cryptoUser: UserWithPrivateKeys = {
        userinfo: {
          id: hexAddr,
          keys: encKeys.map((k) => k.public),
        },
        private: encKeys,
      };
      cryptoInstance.init(cryptoUser);
      cryptoInstance.setHelpers({
        getUsersInfo: async (ids: string[], options?: { forceUpdate?: boolean }) => {
          // ids are hex-encoded addresses; decode to raw for Pocketnet API
          try {
            const selfAddress = address.value ?? "";
            return await resolveCryptoUsersInfo(ids, options, {
              selfAddress,
              requiredKeys: REQUIRED_ENCRYPTION_KEYS,
              loadUsersInfo: (addrs, opts) => appInitializer.loadUsersInfo(addrs, opts),
              getUserData: (addr) => appInitializer.getUserData(addr),
              readSelfIdentity: () => {
                const cached = readSelfProfile(selfAddress);
                return cached?.keys && cached.id != null ? { keys: cached.keys, id: cached.id } : null;
              },
              writeSelfIdentity: (identity) =>
                writeSelfCryptoIdentity(selfAddress, identity, REQUIRED_ENCRYPTION_KEYS),
              readUserStoreIdentity: (addr) => useUserStore().getCryptoIdentity(addr),
              writeUserStoreIdentity: (addr, identity) =>
                useUserStore().upsertCryptoKeys(addr, identity.keys, {
                  id: identity.id,
                  name: identity.name,
                }),
            });
          } catch (e) {
            console.error("[pcrypto] getUsersInfo error:", e);
            throw e;
          }
        },
        isTetatetChat: (room: unknown) =>
          matrixKit.value?.isTetatetChat(room as Record<string, unknown>) ?? false,
        isChatPublic: (room: unknown) =>
          matrixKit.value?.chatIsPublic(room as Record<string, unknown>) ?? false,
        matrixId: (id: string) => matrixService.matrixId(id),
      });
      // WEE-97 item 3: prepare() opens two IndexedDB stores (~50-150ms) —
      // run it concurrently with the Matrix connection below instead of
      // serializing the boot path. Safe because all Pcrypto ls/lse access is
      // optional-chained (storage miss = cache miss), and rooms are only
      // created after the first /sync, by which point prepare has resolved.
      const pcryptoPreparePromise = withTimeout(
        cryptoInstance.prepare(address.value ?? undefined),
        10_000,
        "Pcrypto storage init",
      );
      // Suppress premature unhandled-rejection (real handling happens in the
      // Promise.all together with the Matrix connection below).
      pcryptoPreparePromise.catch(() => {});
      pcrypto.value = cryptoInstance;

      // Step 7: Wire Matrix events → chat store
      matrixError.value = "Wiring events...";
      const chatStore = useChatStore();

      // Step 6.5: Initialize local-first database
      const chatDbKit = initChatDb(
        address.value!,
        async (roomId: string) => pcrypto.value?.rooms[roomId],
        undefined,
        async (url: string) => {
          const { fetchPreview } = await import("@/features/messaging/model/use-link-preview");
          return fetchPreview(url);
        },
        (addresses: string[]) => {
          const others = addresses.filter((a) => a !== address.value);
          if (others.length === 0) return;
          appInitializer.loadUsersInfo(others).catch((e) => {
            console.warn("[auth] decryption key preload failed:", e);
          });
        },
        () => matrixService.getUserId(),
        // Queued sends can resume before the chat has been opened on this
        // boot. An empty crypto cache does not mean the room is public.
        async roomId => {
          const room = await chatStore.ensureRoomCrypto(roomId);
          if (!room && !chatStore.isRoomPublic(roomId)) throw new Error("participant keys not loaded");
          return room;
        },
      );
      chatStore.setChatDbKit(chatDbKit);
      useAiChatStore().setChatDbKit(chatDbKit);

      // WEE-33: spin up the persistent media cache so subsequent chat opens
      // hit the disk cache instead of re-downloading every photo/video.
      // Singleton; safe to call repeatedly across re-inits.
      initMediaCache(chatDbKit.db);

      // Contact aliases (Session 51): hydrate cache from Dexie immediately so
      // chat list / headers do not flash raw addresses before /sync. The live
      // account_data listener (onAccountData) takes over from there.
      chatStore.loadLocalAliases().catch((e) => {
        console.warn("[auth] loadLocalAliases failed:", e);
      });

      // Wire SyncEngine connectivity through the unified connectivity layer.
      // onConnectivityChange fires on @capacitor/network transitions as well
      // as window.online/offline, so Android WebView wake-ups and WiFi↔cellular
      // handovers both feed the engine. Drop any prior subscription first
      // (re-login without a full page reload).
      if (_connectivityUnsub) {
        _connectivityUnsub();
        _connectivityUnsub = null;
      }
      _connectivityUnsub = onConnectivityChange((change) => {
        const switched = isNetworkSwitch(change);
        chatDbKit.syncEngine.setOnline(change.connected, switched);
        if (switched) matrixService.networkSwitched();
      });
      // Only transitions are reported above. An app that starts online must
      // still tell the engine, or sends that failed last time stay failed.
      if (useConnectivity().isOnline.value) chatDbKit.syncEngine.setOnline(true);
      chatStore.setHelpers(matrixKit.value!, cryptoInstance);

      // Wire Pcrypto key-load → decryption retry + peer-keys banner refresh.
      // Without the checkPeerKeys() call the "peer hasn't published encryption
      // keys" banner stayed stuck on screen even after the keys arrived,
      // forcing users to switch chats to clear it.
      if (cryptoInstance) {
        cryptoInstance.onKeysLoaded = (roomId: string) => {
          chatDbKit.retryRoomDecryption?.(roomId);
          void chatDbKit.syncEngine.retryKeyFailures(roomId).catch(logCatch("[auth] retry sends after keys"));
          chatStore.retryRoomPreview(roomId);
          chatStore.checkPeerKeys(roomId).catch(() => { /* best-effort */ });
        };
        // A failed key request must not leave a stale "missing" banner; the
        // re-check reports "loading" and retries for the open chat.
        cryptoInstance.onKeysFailed = (roomId: string) => {
          chatStore.checkPeerKeys(roomId).catch(() => { /* best-effort */ });
        };
      }

      let _lastSyncState: string | null = null;
      matrixService.setHandlers({
        onFirstSyncProgress: (progress) => {
          chatStore.setFirstSyncProgress(progress);
          if (progress.phase === "waiting") matrixService.showNewestChats();
        },
        onNewestChats: (roomIds) => chatStore.addNewestChats(roomIds),
        onSync: (state, info) => {
          const wasDisconnected = _lastSyncState === "ERROR" || _lastSyncState === "RECONNECTING";
          _lastSyncState = state;
          chatDbKit.syncEngine.noteSyncState(state, info?.fromCache);

          if (state === "PREPARED" || state === "SYNCING") {
            chatStore.refreshRooms(state);
            // Save sync token for background polling
            if (address.value) {
              const token = matrixService.client?.getSyncToken?.() ?? "";
              if (token) sessionManager.updateSyncToken(address.value, token);
            }
            // Sync room names to native for push notification display
            if (isNative && state === "PREPARED") {
              import('@/shared/lib/push').then(({ pushService }) => {
                pushService.syncRoomNamesToNative();
                pushService.syncSenderNamesToNative();
              }).catch(logCatch("[auth] Native push name sync"));
            }
            // After recovering from sync error — force full room refresh to catch missed events
            if (wasDisconnected && state === "SYNCING") {
              console.log("[auth] Sync recovered from disconnect — forcing full refresh");
              chatStore.refreshRooms("PREPARED");
            }
          } else if (state === "ERROR" || state === "RECONNECTING") {
            console.warn(`[auth] Sync state: ${state}`);
            chatStore.setSyncState(state);
          } else if (state === "STOPPED") {
            chatStore.setSyncState(state);
          }
          _onSyncStatusCallback?.(state, info);
        },
        // Not gated on roomsInitialized: a limited sync during the catch-up
        // sync is exactly where holes in stored history come from.
        onTimelineReset: (roomId: string, backToken: string | null) => {
          chatStore.handleTimelineReset(roomId, backToken);
        },
        onTimeline: (event: unknown, room: unknown) => {
          const roomId = typeof room === "string" ? room : (room as any)?.roomId;
          if (roomId) chatStore.markRoomChanged(roomId);
          // Skip event processing before initial sync completes — events will be
          // picked up by fullRoomRefresh reconciliation. Processing them early causes
          // Dexie writes → liveQuery notifications against an incomplete room list.
          // WEE-55: the degraded watchdog also flips roomsInitialized=true after a
          // stalled first /sync, so events may be processed before the first full
          // refresh. That is intentional — degraded mode favours showing live
          // events over an infinite preloader, and the eventual PREPARED full
          // refresh reconciles any rooms missed in the meantime.
          if (roomId && chatStore.roomsInitialized) {
            chatStore.handleTimelineEvent(event, roomId);
          }
        },
        onOwnEcho: (event: unknown, roomId: string) => {
          void chatStore.handleOwnEcho(event, roomId);
        },
        onMembership: (_event: unknown, member: unknown) => {
          const roomId = (member as any)?.roomId as string;
          if (roomId) {
            chatStore.markRoomChanged(roomId);
            // Re-evaluate peer-keys after a member event — fixes the stuck
            // "peer hasn't published encryption keys" banner that used to
            // wait until the next chat switch to clear. Rooms are collected
            // over one 500 ms window (not re-armed per event, so a steady
            // stream of member events cannot postpone it) and rechecked
            // together: their keys go out in one request instead of one per
            // room (member list loads emit an event per loaded member).
            _peerKeysRecheckRooms.add(roomId);
            if (!_peerKeysRecheckTimer) _peerKeysRecheckTimer = setTimeout(() => {
              _peerKeysRecheckTimer = null;
              const roomIds = [..._peerKeysRecheckRooms];
              _peerKeysRecheckRooms.clear();
              chatStore.preloadRoomKeys(roomIds.filter((id) => pcrypto.value?.rooms[id]));
              for (const roomId of roomIds) {
                // Refresh the room's cached crypto membership/key state
                // (users/usersinfo) BEFORE checkPeerKeys — canBeEncrypt() only
                // reads that cache, it never refetches on its own. Without this,
                // a member added to an already-prepared room's crypto instance
                // is silently and permanently excluded from the group common
                // key: usershash() keeps hashing the OLD member set, so every
                // future encryptEventGroup() keeps finding and reusing the
                // pre-existing common-key event that was never wrapped for the
                // new member (matrix-crypto.ts getOrCreateCommonKey/usershash).
                // prepare() here is unforced — getusershistory() is a pure local
                // recompute from already-synced room state (no network), and
                // getusersinfo() only skips its *own* forceUpdate flag, so a
                // genuinely new member's keys are still fetched.
                const roomCrypto = pcrypto.value?.rooms[roomId];
                (roomCrypto ? roomCrypto.prepare().catch(logCatch("[auth] Room crypto prepare")) : Promise.resolve())
                  .then(() => chatStore.checkPeerKeys(roomId))
                  .catch(() => { /* best-effort */ });
              }
            }, 500);
          }
          chatStore.refreshRooms();
        },
        onMyMembership: (_room: unknown, membership: string, prevMembership: string | undefined) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const roomId = (_room as any)?.roomId as string;
          if (roomId) chatStore.markRoomChanged(roomId);
          // Guard: skip tombstoning during initial sync — the SDK may emit
          // spurious join→leave transitions while loading rooms from its IndexedDB store.
          // Once roomsInitialized is true, we know the first fullRoomRefresh has completed.
          if (prevMembership === "join" && (membership === "leave" || membership === "ban")) {
            if (roomId && chatStore.roomsInitialized) {
              chatStore.handleKicked(roomId, membership === "ban" ? "banned" : "kicked");
            }
          }
          chatStore.refreshRooms();
        },
        onReceipt: (event: unknown, room: unknown) => {
          chatStore.handleReceiptEvent(event, room);
        },
        onRedaction: (event: unknown, room: unknown) => {
          chatStore.handleRedactionEvent(event, room);
        },
        onTyping: (_event: unknown, member: unknown) => {
          const m = member as Record<string, unknown>;
          const roomId = (m.roomId as string) ?? "";
          const userId = hexDecode(getmatrixid((m.userId as string) ?? ""));
          const isTyping = m.typing as boolean;
          if (!roomId) return;
          const current = chatStore.getTypingUsers(roomId);
          if (isTyping && !current.includes(userId)) {
            chatStore.setTypingUsers(roomId, [...current, userId]);
          } else if (!isTyping) {
            chatStore.setTypingUsers(roomId, current.filter((u) => u !== userId));
          }
        },
        onRoom: (room: unknown) => {
          const roomId = (room as any)?.roomId as string;
          if (roomId) chatStore.markRoomChanged(roomId);
        },
        onRoomAccountData: (event: unknown, room: unknown) => {
          chatStore.handleRoomAccountData(event, room);
        },
        onAccountData: (event: unknown) => {
          // Cross-device contact-alias sync (Session 51) — and any other
          // future global account_data hooks. Errors are swallowed inside.
          chatStore.handleAccountDataEvent(event).catch((e) => {
            console.warn("[auth] handleAccountDataEvent failed:", e);
          });
        },
        onIncomingCall: (call: unknown) => {
          try {
            const callService = useCallService();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            callService.handleIncomingCall(call as any).catch((err: unknown) => {
              console.error("[auth] Failed to handle incoming call:", err);
            });
          } catch (err) {
            console.error("[auth] Failed to handle incoming call:", err);
            try { (call as any).reject?.(); } catch { /* ignore */ }
          }
        },
        onEncryptionKeyArrived: (roomId: string) => {
          chatDbKit.retryRoomDecryption?.(roomId);
        },
      });
      // Route Matrix traffic through Tor reverse proxy on native platforms
      if (isNative) {
        const { torService } = await import('@/shared/lib/tor');
        if (torService.matrixBaseUrl) {
          matrixService.setTorProxyUrl(torService.matrixBaseUrl);
        }
        if (abandoned()) return;
      }

      matrixError.value = "Connecting to Matrix server...";
      bootStatus.setStep("matrix");

      // WEE-46: Xiaomi MIUI / Android 14+ aggressively kills the long-poll
      // before the SDK flips ready, leaving us in a silent "Matrix not ready"
      // state on cold start. Retry-with-backoff turns a single brittle attempt
      // into 3 attempts (1s/2s backoff, 45s per attempt) so transient transport
      // failures don't surface as a fatal boot error.
      // WEE-97 item 3: await the deferred Pcrypto storage init together with
      // the connection — both must be settled before matrixReady flips.
      const [connectResult] = await Promise.all([
        connectMatrixWithRetry(matrixService, {
          attemptTimeoutMs: 45_000,
          maxAttempts: 3,
          baseDelayMs: 1_000,
          maxDelayMs: 30_000,
          onAttempt: (attempt, max) => {
            matrixError.value =
              attempt === 1
                ? "Connecting to Matrix server..."
                : `Reconnecting to Matrix server (attempt ${attempt}/${max})...`;
          },
          onAttemptFail: (attempt, err) => {
            console.warn(
              `[auth] Matrix connect attempt ${attempt} failed:`,
              err instanceof Error ? err.message : err,
            );
          },
          isCancelled: abandoned,
        }),
        pcryptoPreparePromise,
      ]);
      if (abandoned()) return;

      if (connectResult.ready) {
        stopMatrixReconnect();
        _matrixStartFailures = 0;
        bootStatus.setStep("sync");
        matrixReady.value = true;
        matrixError.value = null;

        // Sync Pocketnet name → Matrix displayname when it changed since last push.
        // Fire-and-forget: must not block or break init (see syncDisplayNameAfterInit).
        // When the profile is still loading (Matrix started from the cached
        // profile), fetchUserInfo runs this once it arrives.
        syncOwnDisplayNameToMatrix();

        // WEE-11 (forta-bugs#660): pre-warm the native sender-names cache as
        // soon as Matrix is connected, BEFORE we wait for PREPARED. The
        // PREPARED-time sync below catches future updates, but it can lag
        // first-message FCM pushes on cold start — leaving the Kotlin
        // fallback chain with no cached display name and forcing it onto
        // the (sometimes-Matrix-ID) `sender_display_name` from the push
        // payload. Pre-warming from whatever names the getter already has
        // (room members loaded from Dexie, prior session) closes that gap.
        // Note: when homeserver indexing > 500ms the slow timeline-wait
        // path in push-service.ts still kicks in — that's by design.
        if (isNative) {
          import('@/shared/lib/push').then(({ pushService }) => {
            pushService.syncSenderNamesToNative();
            pushService.syncRoomNamesToNative();
          }).catch((e) => {
            console.warn('[auth] push prewarm failed:', e);
          });
        }

        // Replay any contact_aliases already in the SDK's account_data cache
        // (Session 51). The live "accountData" listener catches future
        // changes; this covers the cold-start window before that fires.
        try {
          const initialAliases = matrixService.getAccountData("m.bastyon.contact_aliases");
          if (initialAliases) {
            chatStore.handleAccountDataEvent({
              getType: () => "m.bastyon.contact_aliases",
              getContent: () => initialAliases,
            }).catch((e) => {
              console.warn("[auth] initial contact_aliases replay failed:", e);
            });
          }
        } catch (e) {
          console.warn("[auth] contact_aliases cold-start read failed:", e);
        }

        // Cache connection info for background sync
        const client = matrixService.client;
        if (client && address.value) {
          const accessToken = client.getAccessToken?.() ?? "";
          const homeserverUrl = client.getHomeserverUrl?.() ?? "";
          if (accessToken && homeserverUrl) {
            sessionManager.updateConnectionInfo(address.value, accessToken, homeserverUrl);
          }
        }

        // Start background pollers for all inactive accounts
        for (const s of sessionManager.getSessions()) {
          if (s.address === activeAddress.value) continue;
          if (s.accessToken && s.homeserverUrl && s.syncToken) {
            backgroundSyncManager.demote({
              address: s.address,
              accessToken: s.accessToken,
              homeserverUrl: s.homeserverUrl,
              syncToken: s.syncToken,
            });
          }
        }

        // Fetch blockchain block height and update Pcrypto (critical for encryption key derivation).
        // In legacy code this was provided by the parent app via pcrypto.set.block().
        appInitializer.getBlockHeight().then((height) => {
          noteBlockHeight(height);
          if (height > 0 && cryptoInstance) {
            cryptoInstance.setBlock({ height });
            console.log("[auth] Pcrypto block height set to", height);
          }
        }).catch((e) => console.warn("[auth] Failed to fetch block height:", e));

        // Periodically update block height (every 60s) — store ref for cleanup on logout
        if (_blockHeightInterval) clearInterval(_blockHeightInterval);
        _blockHeightInterval = setInterval(() => {
          if (!pcrypto.value) { clearInterval(_blockHeightInterval!); _blockHeightInterval = null; return; }
          appInitializer.getBlockHeight().then((height) => {
            noteBlockHeight(height);
            if (height > 0) pcrypto.value!.setBlock({ height });
          }).catch(() => { /* offline is normal here; the next interval tick retries */ });
        }, 60_000);

        // Best-effort blockchain WS — speeds up wallet refresh, registration
        // confirmation and Pcrypto.confirmations. The 60-s polling above stays
        // as fallback when WS cannot be established.
        try {
          blockchainWs.start({
            address: address.value!,
            deviceId: PocketnetInstance.options.device,
            getSignature: () =>
              privateKey.value ? window.POCKETNETINSTANCE.user.signature?.() ?? null : null,
            getApi: () => appInitializer.getRawApi(),
            getLastKnownBlock: () => pcrypto.value?.currentblock?.height ?? 0,
            handlers: {
              onBlock: ({ height }) => {
                noteBlockHeight(height);
                if (height > 0 && pcrypto.value) {
                  pcrypto.value.setBlock({ height });
                }
                // Lazy-import to avoid circular dependency wallet → auth.
                scheduleWalletRefreshFromChain();
                _registrationPollKick?.();
              },
              onTransaction: ({ node }) => {
                if (node) _lastTxNodeHint = node;
                scheduleWalletRefreshFromChain();
                _registrationPollKick?.();
              },
              onUserInfo: ({ addrFrom }) => {
                if (!addrFrom) return;
                appInitializer
                  .loadUsersInfo([addrFrom], { update: true })
                  .then(() => {
                    const fresh = appInitializer.getUserData(addrFrom);
                    if (fresh) {
                      const freshKeys = Array.isArray(fresh.keys)
                        ? (fresh.keys as string[]).filter((k) => typeof k === "string" && !!k)
                        : [];
                      useUserStore().setUser(addrFrom, {
                        address: addrFrom,
                        name: fresh.name ?? "",
                        about: fresh.about ?? "",
                        image: fresh.image ?? "",
                        site: fresh.site ?? "",
                        language: fresh.language ?? "",
                        cachedAt: Date.now(),
                        keys: freshKeys.length > 0 ? freshKeys : undefined,
                        id: (fresh as { id?: number | string }).id,
                      });
                    }
                  })
                  .catch(() => { /* best-effort */ });
              },
            },
          });
        } catch (e) {
          console.warn("[auth] blockchain-ws start failed (non-fatal):", e);
        }

        import("@/features/video-calls/model/call-tab-lock").then(({ initCallTabLock }) => {
          initCallTabLock();
        }).catch((err) => {
          console.warn("[auth] Failed to init call tab lock:", err);
        });

        // Web/Electron has no push service, but its in-tab beep reads the same
        // mute set: pull server mute rules here too, or a group muted on another
        // device keeps beeping in this browser (native syncs after push init).
        if (!isNative && matrixService.client) {
          chatStore.syncMutedRoomsFromMatrix({ fromSdk: true }).catch((err) => {
            console.warn('[auth] Failed to sync muted rooms from Matrix:', err);
          });
        }

        // Init push notifications FIRST (before call bridge which steals focus for audio permission)
        if (isNative && matrixService.client) {
          try {
            const { pushService } = await import('@/shared/lib/push');

            pushService.setActiveRoomGetter(() => chatStore.activeRoomId);

            // Wire optimistic room preview update from push notifications.
            // Uses chatDbKit.rooms (RoomRepository) which is already initialized above.
            // The monotonic guard inside optimisticUpdateFromPush prevents stale
            // push data from overwriting newer /sync data.
            // Skipped when /sync already delivered the event — the push usually
            // trails it while the app is open, and the store has counted and
            // previewed it; a second write counted it twice.
            pushService.setOptimisticRoomUpdater((roomId, preview, timestamp, senderId, eventId) =>
              eventId && chatStore.hasMessage(roomId, eventId)
                ? Promise.resolve(false)
                : chatDbKit.rooms.optimisticUpdateFromPush(roomId, preview, timestamp, senderId, undefined, eventId),
            );

            pushService.setRoomInfoGetter((roomId) => {
              // Use Dexie-backed store (has resolved names) instead of Matrix SDK (may return hash)
              const chatRoom = chatStore.rooms.find(r => r.id === roomId);
              if (chatRoom?.name) return { roomName: chatRoom.name, isGroup: chatRoom.isGroup };
              // Fallback to Matrix SDK. Group-ness is unknown here, so the
              // notification degrades to the direct-chat layout rather than
              // guessing from the member count.
              const room = matrixService.client?.getRoom(roomId);
              if (!room) return null;
              return { roomName: room.name || 'Forta Chat' };
            });

            pushService.setAllRoomNamesGetter(() => {
              const map: Record<string, string> = {};
              for (const room of withoutHiddenChats(chatStore.rooms)) {
                // An unresolved 1:1 name (#hash, the peer's address) would become
                // the notification title; skip it so native keeps its last good one.
                const peerAddr = room.avatar?.startsWith("__pocketnet__:")
                  ? room.avatar.slice("__pocketnet__:".length)
                  : undefined;
                if (!room.name || (!room.isGroup && !looksLikeProperName(room.name, peerAddr))) continue;
                map[room.id] = room.name;
              }
              return map;
            });

            pushService.setAllGroupRoomsGetter(() => {
              const map: Record<string, boolean> = {};
              for (const room of withoutHiddenChats(chatStore.rooms)) {
                map[room.id] = room.isGroup;
              }
              return map;
            });

            pushService.setAllSenderNamesGetter(() => {
              const client = matrixService.client;
              if (!client) return {};
              const users = useUserStore().users;
              return collectSenderNames({
                sdkRooms: client.getRooms(),
                chatRooms: chatStore.rooms,
                matrixId: (hexId) => matrixService.matrixId(hexId),
                profileName: (hexId) => {
                  const addr = hexDecode(hexId);
                  const name = users[addr]?.name;
                  return name && looksLikeProperName(name, addr) ? name : "";
                },
              });
            });

            pushService.setSenderNameGetter((userId) => {
              const hexId = getmatrixid(userId);
              const addr = hexId ? hexDecode(hexId) : "";
              const name = addr ? useUserStore().users[addr]?.name : "";
              return name && looksLikeProperName(name, addr) ? name : null;
            });

            console.log('[auth] Initializing push service...');
            await pushService.init(matrixService.client);

            // WEE-44 / forta-bugs#561, #817: mute state is now authoritative
            // on the Matrix server (push rules). Refresh the local mute set
            // from the server right after push init so the user sees the
            // same mute state across devices and across APK reinstalls —
            // localStorage is treated as a cache, not the source of truth.
            // Not awaited: it may take until the first /sync (30 s at most), and
            // the sign-in screen and the wiring of calls below waited with it.
            chatStore.syncMutedRoomsFromMatrix({ fromSdk: true }).catch((err) => {
              console.warn('[auth] Failed to sync muted rooms from Matrix:', err);
            });

            // WEE-52 / forta-bugs#167: re-sync mute state when the app comes
            // back to foreground. On Android, the OS can purge localStorage
            // (per-WebView eviction under memory pressure, OEM cleanups) while
            // the app is backgrounded. Without this listener the cache desync
            // surfaces as "I muted the group but notifications came back after
            // I closed the app for a while". Re-pulling push rules on resume
            // restores the user's intent without requiring a re-login.
            //
            // The handle is stashed in `_appStateHandle` (declared at module
            // top alongside other per-account cleanup refs) so logout can
            // detach it — otherwise a re-login would stack a second listener
            // on top of the first.
            if (isNative) {
              try {
                if (_appStateHandle) {
                  await _appStateHandle.remove().catch(() => { /* ignore */ });
                  _appStateHandle = null;
                }
                const { App } = await import('@capacitor/app');
                _appStateHandle = await App.addListener('appStateChange', ({ isActive }) => {
                  // Here too: the listener further down is not added once this one exists.
                  backgroundSyncManager.setAppState(isActive);
                  if (!isActive) return;
                  chatStore.syncMutedRoomsFromMatrix().catch((err) => {
                    console.warn('[auth] resume sync mute failed:', err);
                  });
                });
              } catch (err) {
                console.warn('[auth] Failed to wire app-resume mute sync:', err);
              }
            }

            // Wire call handler after push init (needs nativeCallBridge)
            try {
              const { nativeCallBridge } = await import('@/shared/lib/native-calls');
              pushService.setCallHandler((data) => {
                nativeCallBridge.reportIncomingCall(data);
              });
            } catch (err) {
              console.warn("[auth] Failed to wire push call handler:", err);
            }
          } catch (err) {
            console.error("[auth] Failed to init push service:", err);
          }
        }

        // Wire native call bridge on Capacitor (isolated from push)
        if (isNative) {
          try {
            const { nativeCallBridge } = await import('@/shared/lib/native-calls');
            const callService = useCallService();
            await nativeCallBridge.wire(callService);
          } catch (err) {
            console.warn("[auth] Failed to init native call bridge:", err);
          }
          try {
            const { installCallHangupContextProvider } = await import('@/features/video-calls/model/call-hangup-context');
            installCallHangupContextProvider();
          } catch (err) {
            console.warn("[auth] Failed to install the call hangup context:", err);
          }

          // App-resume audio watchdog. Recovers from a stuck VoIP audio
          // mode when a previous call's finalize did not complete (JS
          // process killed, OEM stopped the foreground service, etc.).
          // setupAudioWatchdog is internally idempotent.
          try {
            const { setupAudioWatchdog } = await import('@/features/video-calls/model/audio-watchdog');
            await setupAudioWatchdog();
          } catch (err) {
            console.warn("[auth] Failed to set up audio watchdog:", err);
          }

          // Switch background sync interval when app goes to background
          // Guard: only register once (prevent leak on account switch → re-init)
          if (!_appStateHandle) {
            import("@capacitor/app").then(({ App: CapApp }) => {
              CapApp.addListener("appStateChange", ({ isActive }) => {
                backgroundSyncManager.setAppState(isActive);
              }).then(handle => { _appStateHandle = handle; }).catch(logCatch("[auth] App state listener"));
            }).catch(logCatch("[auth] Capacitor App import"));
          }
        }

        // Note: rooms are loaded by the onSync("PREPARED") callback which
        // fires once the initial sync completes. Handlers are wired before
        // startClient(), so the event cannot be missed. Calling refreshRoomsNow()
        // here would run with 0 rooms (sync hasn't finished) and poison the
        // IndexedDB cache with an empty array.
      } else {
        const lastErr = connectResult.lastError;
        const reason =
          lastErr instanceof Error
            ? lastErr.message
            : lastErr
              ? String(lastErr)
              : matrixService.error || "Matrix init failed";
        console.error(
          `[auth] Matrix client NOT ready after ${connectResult.attempts} attempt(s):`,
          reason,
        );
        matrixError.value = reason;
        armMatrixReconnectAfterFailure(startedOffline);
        if (bootStatus.state.value === "booting") {
          bootStatus.setError(reason, "matrix-unreachable");
        }
      }
    } catch (e) {
      if (abandoned()) return;
      console.error("[auth] Matrix init error:", e);
      matrixError.value = String(e);
      armMatrixReconnectAfterFailure(startedOffline);
      if (bootStatus.state.value === 'booting') {
        bootStatus.setError(`Matrix initialization failed: ${matrixError.value}`);
      }
    }
  };

  /** Give the Pocketnet SDK the account's address and key pair (signed
   *  requests, wallet). Both are known locally — this used to run only inside
   *  a successful own-profile load, so one failed getuserprofile at boot left
   *  the SDK without a signer for the whole session. The key is looked up when
   *  something is signed: a locked app has none. */
  const configureSdkUser = (addr: string) => {
    PocketnetInstanceConfigurator.setUserAddress(addr);
    PocketnetInstanceConfigurator.setUserGetKeyPairFc(() => {
      const key = sessionManager.getSession(addr)?.privateKey;
      if (!key) throw new Error("No signing key: the app is locked");
      return createKeyPair(key);
    });
  };

  // A failed own-profile load was never retried (only logged as non-fatal),
  // so the session ran without the profile until a manual reload. Retry in
  // the background; one request per minute at most once backed off.
  const ownProfileRetry = createBackoffRetry([3_000, 10_000, 30_000, 60_000]);
  const cancelOwnProfileRetry = () => ownProfileRetry.cancel();
  const scheduleOwnProfileRetry = (requestAddress: string) => {
    // Registration runs its own poll for the profile.
    if (registrationPending.value) return;
    ownProfileRetry.schedule(() => {
      if (address.value !== requestAddress) return;
      void fetchUserInfo();
    });
  };

  const fetchUserInfo = async () => {
    if (!address.value || !privateKey.value) {
      return;
    }

    // Snapshot the active address so a logout + re-login that races with the
    // RPC cannot cause us to write the first account's profile into the
    // second account's cache slot.
    const requestAddress = address.value;
    configureSdkUser(requestAddress);
    // Image URL rewriting list; goes out with the profile once the proxy answered.
    void appInitializer.loadArchivedPeertubeServers();

    // During registration the local SDK may still hold an empty profile from
    // the first post-login getuserprofile — always hit the network.
    const forceNetwork = registrationPending.value || !!pendingRegProfile.value;

    // Proxy nodes occasionally answer 408 here (observed in production), or
    // — same root cause as the registration RPCs (WEE-23) — simply never
    // respond, in which case the SDK fetch never settles at all. try/catch
    // alone only guards the 408 case; an unresolved fetch would hang this
    // await forever and, during registration, block completeLoginNetwork()
    // from ever reaching initMatrix() — leaving the chat page's room-list
    // skeleton spinning with no watchdog started (forta-bugs, "chat window
    // preloader hangs after registration until manual reload"). 15s matches
    // REGISTRATION_RPC_TIMEOUT for this class of proxy call.
    try {
      const loaded = await withTimeout(
        appInitializer.initializeAndFetchUserData(
          requestAddress,
          (userData: UserData) => {
            // Defensive: app-initializer guards against undefined userData, but
            // this callback is reached from three flows (login, onConfirmed,
            // HMR) and any future refactor could reintroduce undefined. If it
            // happens, we must not throw — throwing here used to cascade into
            // login()'s catch and surface as "Invalid private key or mnemonic"
            // on the register page after a successful registration.
            if (!userData) return;

            // Bail if the active account changed mid-flight — the response
            // belongs to a logged-out session and must not touch the new one.
            if (address.value !== requestAddress) return;

            // Merge cached self-profile (last user save) into the remote snapshot
            // so a stale Pocketnet `getuserprofile` response cannot revert the
            // user's name within the propagation window — WEE-26 / forta-bugs#596,
            // #580. When no cache exists or the local edit is older than the grace
            // window, remote wins unchanged.
            const cached = readSelfProfile(requestAddress);
            const merged = mergeSelfProfileWithRemote(cached, userData);

            setUserInfo(merged);
            syncOwnDisplayNameToMatrix();

            writeSelfProfile({
              address: requestAddress,
              name: merged.name ?? "",
              about: merged.about ?? "",
              image: merged.image ?? "",
              site: merged.site ?? "",
              language: merged.language ?? "",
              localEditedAt: cached?.localEditedAt ?? 0,
              syncedAt: Date.now(),
            });
            // Keys + numeric id let room crypto resolve the own participant
            // offline next time (see resolveCryptoUsersInfo).
            const selfId = (userData as { id?: number | string }).id;
            if (Array.isArray(userData.keys) && selfId != null) {
              writeSelfCryptoIdentity(
                requestAddress,
                { keys: userData.keys as string[], id: selfId },
                REQUIRED_ENCRYPTION_KEYS,
              );
            }

            // Sync own profile to userStore so Avatar components show correct name/initial
            // and room crypto can read own/peer keys offline from the same cache.
            if (merged.name) {
              const ownKeys = Array.isArray(userData.keys)
                ? (userData.keys as string[]).filter((k) => typeof k === "string" && !!k)
                : [];
              useUserStore().setUser(requestAddress, {
                address: requestAddress,
                name: merged.name ?? "",
                about: merged.about ?? "",
                image: merged.image ?? "",
                site: merged.site ?? "",
                language: merged.language ?? "",
                keys: ownKeys.length > 0 ? ownKeys : undefined,
                id: selfId,
              });
            }
          },
          forceNetwork ? { update: true } : undefined,
        ),
        RPC_CALL_TIMEOUT,
        "fetchUserInfo",
      );
      // null without an error = API not ready (no reachable proxy) or no
      // profile row — the same "failed at boot" case, so keep retrying.
      if (address.value === requestAddress) {
        if (loaded) cancelOwnProfileRetry();
        else scheduleOwnProfileRetry(requestAddress);
      }
    } catch (e) {
      console.warn("[auth] fetchUserInfo: initializeAndFetchUserData failed (non-fatal):", e);
      if (address.value === requestAddress) scheduleOwnProfileRetry(requestAddress);
    }
  };

  /** Verify user has 12 published encryption keys; re-publish if missing.
   *  Called on every login to catch users stuck in broken state.
   *  Uses SDK getuserprofile with update:true (not cache-only) to avoid false negatives.
   *  Skips if registration is already in progress (register() handles it). */
  const verifyAndRepublishKeys = async () => {
    if (!address.value || !privateKey.value) return;
    // The account this check is for. Read again after every await: an account
    // switch between them published A's profile under B's address and keys
    // (review 2026-10-08, H2).
    const subjectAddress = address.value;
    const subjectKey = privateKey.value;
    const accountChanged = () => address.value !== subjectAddress || privateKey.value !== subjectKey;

    // Don't interfere with active registration — register() manages its own poll
    if (registrationPending.value || pendingRegProfile.value) {
      console.log("[auth] Key verification skipped — registration in progress");
      return;
    }

    // Step 1: Quick check via local SDK cache.
    const userData = appInitializer.getUserData(subjectAddress);
    const cachedKeyCount = countCachedKeys(userData);

    // Step 2: Cache may be stale/empty after login — verify via fresh SDK
    // profile load, but only when the cache is short.
    let blockchainKeyCount: number | null = null;
    let blockchainCheckFailed = false;
    if (cachedKeyCount < REQUIRED_ENCRYPTION_KEYS) {
      console.log("[auth] Cache shows", cachedKeyCount, "keys, verifying via RPC...");
      try {
        const rawProfiles = await appInitializer.loadUsersInfoRaw([subjectAddress]);
        blockchainKeyCount = countPublishedKeys(rawProfiles[0]);
      } catch (e) {
        console.warn("[auth] RPC key check failed, skipping re-publish:", e);
        blockchainCheckFailed = true;
      }
      if (accountChanged()) return;
    }

    // checkUnspents only affects the republish-vs-needs-funds split; query it
    // only when a re-publish might actually be required (cache short, RPC
    // conclusive, and the chain itself confirms < 12 keys).
    const mayNeedRepublish =
      cachedKeyCount < REQUIRED_ENCRYPTION_KEYS &&
      !blockchainCheckFailed &&
      (blockchainKeyCount ?? 0) < REQUIRED_ENCRYPTION_KEYS;
    const hasUnspents = mayNeedRepublish
      ? await appInitializer.checkUnspents(subjectAddress)
      : false;
    if (accountChanged()) return;

    const action = resolveKeyRepublishAction({
      cachedKeyCount,
      blockchainKeyCount,
      blockchainCheckFailed,
      hasUnspents,
    });

    // CRITICAL (WEE-35 / forta-bugs#520): this runs on the login path for an
    // ALREADY-AUTHENTICATED account (register()'s own auto-login is guarded out
    // above). It must NEVER flip `registrationPending` — that mounts the
    // full-screen RegistrationStepper ("Подготовка аккаунта / Requesting
    // resources for registration on the network") over a valid session and
    // hangs the user. This was the visible symptom for Bastyon-registered
    // accounts (whose blockchain profile lacks Forta's 12 keys) and for
    // transient empty-keys RPC responses. Re-publishing happens silently in the
    // background; recovery when unfunded is the manual republishKeysFromUi flow.
    switch (action.kind) {
      case "keys-ok":
        console.log(`[auth] Key verification OK (${action.source}):`, action.keyCount, "keys");
        return;
      case "rpc-failed":
        // Inconclusive — don't block login, keys may well be fine.
        return;
      case "needs-funds":
        // Existing on-chain account without Forta keys → registered elsewhere
        // (Bastyon). Flag it for the dual-install warning (WEE-35).
        likelyBastyonUser.value = true;
        interopLog("auth", "existing account missing Forta keys (no PKOIN) — likely Bastyon-registered");
        console.warn("[auth] Missing encryption keys but no PKOIN — login proceeds, publish keys later from settings");
        return;
      case "republish": {
        likelyBastyonUser.value = true;
        interopLog("auth", "existing account missing Forta keys — re-publishing in background, likely Bastyon-registered");
        const encPublicKeys = generateEncryptionKeys(subjectKey).map(k => k.public);
        const profile = {
          name: userData?.name ?? "",
          language: userData?.language ?? "en",
          about: userData?.about ?? "",
        };
        const image = userData?.image ?? "";
        const republishAddress = subjectAddress;
        // Fire-and-forget: the broadcast is a blockchain round-trip that must
        // not add latency to login. It can no longer hang the UI (never flips
        // registrationPending) and failure is non-fatal — login proceeds either
        // way and the manual republishKeysFromUi flow remains as recovery.
        void (async () => {
          try {
            await appInitializer.syncNodeTime();
            // The broadcast signs with the signed-in account's key.
            if (accountChanged()) {
              console.warn("[auth] Background key re-publish dropped: the account changed");
              return;
            }
            await appInitializer.registerUserProfile(republishAddress, profile, encPublicKeys, image);
            console.log("[auth] Encryption keys re-published in background (existing-account login)");
          } catch (e) {
            console.error("[auth] Background key re-publish failed (login proceeds):", e);
          }
        })();
        return;
      }
    }
  };

  /** UI-safe variant of {@link verifyAndRepublishKeys}. Same verify step,
   *  but on a republish-needed path it broadcasts directly without flipping
   *  `registrationPending` (which would mount RegistrationStepper over the
   *  running session — see App.vue). Caller-friendly result lets the UI
   *  show a toast instead of swallowing state changes. */
  type RepublishResult =
    | { state: "already-ok"; keys: number }
    | { state: "republished" }
    | { state: "needs-funds" }
    | { state: "broadcast-failed"; reason: string }
    | { state: "skipped"; reason: string };

  const republishKeysFromUi = async (): Promise<RepublishResult> => {
    if (!address.value || !privateKey.value) {
      return { state: "skipped", reason: "no-credentials" };
    }
    if (registrationPending.value || pendingRegProfile.value) {
      return { state: "skipped", reason: "registration-in-progress" };
    }

    const userData = appInitializer.getUserData(address.value);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cachedKeys: string[] = (userData as any)?.keys ?? [];
    if (cachedKeys.length >= 12) {
      return { state: "already-ok", keys: cachedKeys.length };
    }

    let blockchainKeys: string[] = [];
    try {
      const rawProfiles = await appInitializer.loadUsersInfoRaw([address.value]);
      const rawProfile = rawProfiles[0];
      if (rawProfile) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawKeys = (rawProfile as any).k ?? (rawProfile as any).keys ?? "";
        if (Array.isArray(rawKeys)) {
          blockchainKeys = rawKeys.filter((k: string) => k);
        } else if (typeof rawKeys === "string" && rawKeys) {
          blockchainKeys = rawKeys.split(",").filter((k: string) => k);
        }
      }
    } catch (e) {
      return { state: "broadcast-failed", reason: e instanceof Error ? e.message : "rpc-failed" };
    }
    if (blockchainKeys.length >= 12) {
      return { state: "already-ok", keys: blockchainKeys.length };
    }

    const hasUnspents = await appInitializer.checkUnspents(address.value);
    if (!hasUnspents) {
      return { state: "needs-funds" };
    }

    const encKeys = generateEncryptionKeys(privateKey.value);
    const encPublicKeys = encKeys.map(k => k.public);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const name = (userData as any)?.name ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const language = (userData as any)?.language ?? "en";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const about = (userData as any)?.about ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const image = (userData as any)?.image ?? "";

    try {
      await appInitializer.syncNodeTime();
      await appInitializer.registerUserProfile(address.value, { name, language, about }, encPublicKeys, image);
      return { state: "republished" };
    } catch (e) {
      console.error("[auth] republishKeysFromUi broadcast failed:", e);
      return { state: "broadcast-failed", reason: e instanceof Error ? e.message : "broadcast-failed" };
    }
  };

  /** Synchronous half of login: derive keys from the mnemonic/private key and
   *  establish the auth session. Throws on a bad credential (caller wraps in
   *  try/catch — see `login` and `register`).
   *
   *  Split out from the network half below (WEE-XX) so `register()` can start
   *  the bounded registration poll (30-min PollTimer) right after this,
   *  instead of after the whole login chain — see `completeLoginNetwork`. */
  const establishAuthSession = (cryptoCredential: string): AuthData => {
    const keyPair = createKeyPair(cryptoCredential);
    const addr = getAddressFromPubKey(keyPair.publicKey);
    if (!addr) throw new Error("Failed to derive address");

    const authData: AuthData = {
      address: addr,
      privateKey: convertToHexString(keyPair.privateKey)
    };
    setAuthData(authData);

    // WEE-102: hydrate local contact aliases from Dexie BEFORE any network
    // step (fetchUserInfo / verifyAndRepublishKeys / initMatrix). Offline,
    // those steps can stall and the alias hydration buried inside initMatrix
    // would never run, leaving every renamed contact stuck on its raw
    // nickname. Reading Dexie needs no connectivity, so it is safe and
    // user-visible from the first frame; initMatrix's loadLocalAliases later
    // refreshes it via the live kit.
    useChatStore().hydrateLocalAliasesEarly(addr).catch(() => { /* best-effort */ });

    return authData;
  };

  /** Network half of login: profile fetch, key verification, Matrix init.
   *  Effectively non-throwing for the registration path — fetchUserInfo is
   *  internally try/caught (proxy 408s observed in production),
   *  verifyAndRepublishKeys short-circuits while registrationPending is set,
   *  and initMatrix() catches its own errors — but kept `async`/unswallowed
   *  here so a genuinely unexpected throw still surfaces to callers that
   *  await it directly (e.g. the plain `login()` below). */
  const completeLoginNetwork = async (): Promise<void> => {
    await fetchUserInfo();

    // Verify encryption keys are published; re-publish if missing
    await verifyAndRepublishKeys();

    // Initialize Matrix after successful auth
    await initMatrix();

    // Bind per-account localStorage keys (pinned/muted rooms)
    if (address.value) {
      useChatStore().bindAccountKeys(address.value);
    }
  };

  const { execute: login, isLoading: isLoggingIn } = useAsyncOperation(
    async (cryptoCredential: string) => {
      try {
        const authData = establishAuthSession(cryptoCredential);
        if (!(await keepNewSession(authData.address!))) return { data: null, error: tRaw("auth.notSaved") };
        await completeLoginNetwork();
        return { data: authData, error: null };
      } catch (e){
        console.error(e)
        return { data: null, error: "Invalid private key or mnemonic" };
      }
    }
  );

  /** WEE-102: hydrate local contact aliases from Dexie ahead of any network
   *  step. Used by the cold-boot path (App.vue) where `fetchUserInfo()` runs —
   *  and can stall offline — before `initMatrix()` would otherwise hydrate them.
   *  No-op until the session address is known. Best-effort; never throws. */
  const hydrateLocalAliasesEarly = async (): Promise<void> => {
    if (!address.value) return;
    await useChatStore().hydrateLocalAliasesEarly(address.value);
  };

  const logout = async () => {
    const logoutAddress = activeAddress.value;

    // ── 0. Clear in-memory auth state ──
    userInfo.value = undefined;
    cancelOwnProfileRetry();

    // ── 1. Reset Pinia stores (in-memory state) ──
    useChatStore().cleanup();
    useUserStore().cleanup();
    useCallStore().clearCall();
    useChannelStore().cleanup();
    useAiChatStore().cleanup();
    // Releases local-ai's native runtime contexts (not the account's AI-chat
    // history — that lives in Dexie and is wiped by deleteChatDb() below,
    // roadmap 2.4/7.2). Never throws; no-op if no client was ever created.
    useLocalAiStore().releaseRuntime().catch(() => { /* releaseRuntime never throws; guard only */ });

    // ── 1.5. Stop best-effort blockchain WS BEFORE Matrix teardown so its
    //         handlers can't try to refresh torn-down stores. ──
    try { blockchainWs.stop(); } catch { /* ignore */ }
    clearWalletRefreshSchedule();

    // ── 1.7. Stop this device's pushes for the account. Needs the Matrix
    //         client's access token, so before the teardown below; without it
    //         a signed-out phone kept ringing for the account (Pixel, TEST3,
    //         2026-09-24). Bounded and never throws. ──
    try {
      const { pushService } = await import('@/shared/lib/push');
      await pushService.unregisterForLogout();
    } catch (e) {
      console.warn('[auth] push unregister on logout failed:', e);
    }

    // ── 2. Tear down Matrix (before async DB work to stop incoming events) ──
    resetMatrixClientService();
    abandonMatrixStart();
    deleteFirstSyncAnswers(logoutAddress);
    _matrixStartFailures = 0;
    // The next sign-in of this account must log in, not reuse the old token.
    if (logoutAddress) clearCachedMatrixSession(logoutAddress);
    matrixReady.value = false;
    matrixError.value = null;
    matrixKit.value = null;

    if (pcrypto.value) {
      // destroy() also terminates the crypto worker (per-account key cache)
      pcrypto.value.destroy();
      pcrypto.value = null;
    }
    // WEE-97: drop memoized BIP32 key material with the rest of the session
    clearEncryptionKeysCache();

    // ── 3. Clean up listeners & intervals ──
    if (_connectivityUnsub) { _connectivityUnsub(); _connectivityUnsub = null; }
    stopMatrixReconnect();
    if (_blockHeightInterval) { clearInterval(_blockHeightInterval); _blockHeightInterval = null; }
    clearPeerKeysRecheck();
    if (_appStateHandle) {
      await _appStateHandle.remove().catch(() => { /* ignore */ });
      _appStateHandle = null;
    }

    // ── 4. Clear localStorage account data ──
    clearAllDrafts();
    clearQueue();
    clearAccountLocalStorage(logoutAddress ?? undefined);
    // Drop self-profile snapshot (WEE-26). Routed through the cache helper
    // so the key prefix stays a single source of truth.
    if (logoutAddress) clearSelfProfile(logoutAddress);
    // Drop any still-queued UserInfo action for this address (see
    // pendingUserInfoActions doc comment) — cancelRegistration already does
    // this on its own path, but logout can also fire mid-registration (app
    // closed and relaunched, or any future caller), and AppInitializer is a
    // session-lifetime singleton that would otherwise keep a stale non-terminal
    // action around for reuse if this address ever registers again.
    if (logoutAddress) appInitializer.clearPendingUserInfoAction(logoutAddress);

    // ── 5. Delete Dexie local-first database (await to prevent race with re-login) ──
    // Clear the persistent media cache FIRST so we wipe Capacitor Filesystem
    // entries before Dexie (which holds the index + web-fallback blobs) is
    // torn down. Otherwise the Filesystem entries leak to disk under the
    // new user's session.
    await clearMediaCache();
    await deleteChatDb().catch(logCatch("[auth] Logout: delete chat DB"));

    // ── 6. Delete legacy IndexedDB cache ──
    deleteLegacyCache();

    // ── 7. Fire-and-forget cleanup ──
    import("@/features/video-calls/model/call-tab-lock").then(({ destroyCallTabLock }) => {
      destroyCallTabLock();
    }).catch(() => { /* ignore */ });

    // Stop the voice player before its pinned blob URL is revoked below —
    // playback no longer stops on chat switch, only on logout.
    import("@/features/messaging/model/use-audio-playback").then(({ resetAudioPlaybackForLogout }) => {
      resetAudioPlaybackForLogout();
    }).catch(() => { /* ignore */ });

    import("@/features/messaging/model/use-file-download").then(({ revokeAllFileUrls }) => {
      revokeAllFileUrls();
    }).catch(() => { /* ignore */ });

    setRegistrationPending(false);
    setPendingRegProfile(null);
    setRegistrationPhase("init");
    likelyBastyonUser.value = false;
    stopRegistrationPoll();
    clearMnemonic();

    // Clear the global POCKETNETINSTANCE.user.address.value to prevent
    // credential leakage into the next session (two users registering
    // simultaneously could otherwise end up logged in as each other).
    PocketnetInstanceConfigurator.clearGlobalUser();

    // ── 8. Stop all background pollers ──
    backgroundSyncManager.stopAll();

    // ── 9. Remove session from manager ──
    if (logoutAddress) {
      sessionManager.removeSession(logoutAddress);
    }
    syncSessionsFromStorage();
    await sessionsSaved();
  };

  // ── Registration methods ──

  const generateRegistrationKeys = () => {
    // Recover a mnemonic persisted from a prior SaveMnemonicStep mount —
    // protects the user's seed phrase against component unmounts (route
    // change, Android backgrounding, HMR) before registration completes.
    const stored = loadMnemonic();
    const mnemonic = stored && bitcoin.bip39.validateMnemonic(stored)
      ? stored
      : bitcoin.bip39.generateMnemonic();

    const keyPair = createKeyPair(mnemonic);
    const addr = getAddressFromPubKey(keyPair.publicKey);
    if (!addr) throw new Error("Failed to derive address from generated keys");

    regMnemonic.value = mnemonic;
    regAddress.value = addr;
    regPrivateKeyHex.value = convertToHexString(keyPair.privateKey);
    saveMnemonic(mnemonic);

    // Set user context so fetchauth can sign requests (required for captcha)
    PocketnetInstanceConfigurator.setUserAddress(addr);
    PocketnetInstanceConfigurator.setUserGetKeyPairFc(() => createKeyPair(mnemonic));
  };

  const findRegistrationProxy = async () => {
    // Retry proxy lookup via ProxyRotator when a single getRegistrationProxy
    // call returns null or throws — this happened on dead pocketnet nodes and
    // used to surface as "registration hangs 12 hours". Up to 3 attempts.
    const rotator = new ProxyRotator([0, 1, 2]);
    const proxy = await rotator.call(async () => {
      const p = await appInitializer.getRegistrationProxy();
      if (!p) throw new Error("No registration proxy available");
      return p;
    });
    regProxyId.value = proxy.id;
    return proxy;
  };

  const fetchCaptcha = async () => {
    // Fetch with proxy fallback: a blocked/unreachable proxy (WEE-23, same
    // root cause as WEE-13) is rotated past instead of hanging the captcha step.
    const result = await fetchCaptchaWithProxyFallback({
      getProxyId: () => regProxyId.value,
      pickProxy: async () => {
        // New proxy issues a new captcha session — drop any stale captcha id.
        regCaptchaId.value = null;
        const proxy = await findRegistrationProxy();
        return proxy.id;
      },
      getCaptcha: (proxyId) =>
        appInitializer.getCaptcha(proxyId, regCaptchaId.value || undefined),
    });
    regCaptchaId.value = result.id;
    regCaptchaDone.value = false;
    return result;
  };

  const submitCaptcha = async (text: string) => {
    if (!regProxyId.value || !regCaptchaId.value) throw new Error("No captcha in progress");
    const result = await appInitializer.solveCaptcha(regProxyId.value, regCaptchaId.value, text);
    if (!result || !result.done) {
      regCaptchaDone.value = false;
      throw new Error("Incorrect captcha solution");
    }
    regCaptchaDone.value = true;
    return result;
  };

  /** Requests PKOIN funding for the just-solved captcha. Kept as a separate
   *  call from submitCaptcha() (not folded into it) so a wrong-answer
   *  failure and a funding failure are two structurally distinct call sites
   *  for the caller (see CaptchaStep.vue) instead of one function silently
   *  doing "verify captcha AND spend it" — that would give a future change
   *  (e.g. a retry-on-wrong-answer path) no seam to avoid accidentally
   *  re-triggering funding too.
   *
   *  Called right after submitCaptcha() succeeds (CaptchaStep.vue), not
   *  deferred to register() — a captcha grant can be single-use/time-limited
   *  server-side, and deferring funding to the final wizard step (after the
   *  user reviews/copies their mnemonic, an arbitrarily long delay) used to
   *  surface funding failures as a dead-end "Retry" loop with no way back to
   *  get a fresh captcha. */
  const requestRegistrationFunding = async () => {
    if (!regAddress.value || !regProxyId.value || !regCaptchaId.value) {
      throw new Error("No captcha in progress");
    }
    try {
      await appInitializer.requestFreeRegistration(regAddress.value, regCaptchaId.value, regProxyId.value);
    } catch (e) {
      // This specific captcha grant is burned — reset it so the caller gets
      // a fresh captcha instead of retrying with a doomed id pair.
      regCaptchaId.value = null;
      regCaptchaDone.value = false;
      throw e;
    }
  };

  /** Check if a username is already taken on the blockchain.
   *  Returns the owning address if taken, null if available. */
  const checkUsername = async (name: string): Promise<string | null> => {
    return appInitializer.checkUsernameExists(name);
  };

  const register = async (profile: { name: string; language: string; about: string; image?: string }) => {
    // PKOIN was already requested in submitCaptcha() right after the captcha
    // was solved (see there) — no separate free-balance step here anymore.
    if (!regAddress.value || !regMnemonic.value || !regCaptchaDone.value) {
      throw new Error("Registration state incomplete");
    }

    // 1. Generate encryption public keys (12 BIP32 keys) for chat encryption
    const encKeys = generateEncryptionKeys(regPrivateKeyHex.value!);
    const encPublicKeys = encKeys.map(k => k.public);

    // 2. Save profile for deferred broadcast (PKOIN hasn't arrived yet)
    setPendingRegProfile({ ...profile, encPublicKeys });

    // 3. Auto-login with the generated mnemonic (sets up SDK account + Matrix).
    // Split into a sync half (derive keys, set auth state) and a network half
    // (profile fetch, key verification, Matrix init) so the bounded
    // registration poll (30-min PollTimer, per-RPC withTimeout) can start
    // right after the sync half — previously it only started once the whole
    // network half had finished, and that chain had no top-level timeout of
    // its own, so a dead/blocked proxy there (observed: fetchUserInfo 408s)
    // could hang the "Подготовка аккаунта" screen with no safety net at all.
    const mnemonic = regMnemonic.value;
    clearRegistrationState();

    try {
      establishAuthSession(mnemonic);
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : 'Login failed after registration');
    }

    // Mark as pending — blockchain hasn't confirmed yet
    setRegistrationPending(true);
    setRegistrationPhase('init');

    // 4. Start polling now — will broadcast UserInfo when PKOIN arrives, then
    // wait for confirmation. Runs concurrently with the network login below;
    // onRegistrationConfirmed() already re-runs initMatrix() itself if Matrix
    // isn't ready yet by the time the blockchain confirms, so the ordering
    // here is safe.
    startRegistrationPoll();

    // Network login continues in the background. Effectively non-fatal for
    // registration (see completeLoginNetwork) — swallow defensively so a
    // genuinely unexpected throw doesn't become an unhandled rejection.
    completeLoginNetwork().catch((e) => {
      console.warn("[auth] completeLoginNetwork failed during registration auto-login (non-fatal, poll continues):", e);
    });
  };

  /** Retry registration with a new username after code 18 error.
   *  Re-uses existing PKOIN and encryption keys — only changes the display name. */
  const retryRegistrationWithNewName = async (newName: string) => {
    if (!address.value || !privateKey.value) throw new Error("Not authenticated");
    registrationUsernameError.value = false;

    // Re-derive encryption keys (same as original registration)
    const encKeys = generateEncryptionKeys(privateKey.value);
    const encPublicKeys = encKeys.map(k => k.public);

    // Re-build pending profile with new name
    const language = pendingRegProfile.value?.language ?? "en";
    const about = pendingRegProfile.value?.about ?? "";
    const image = pendingRegProfile.value?.image;

    // Drop any still-queued UserInfo action for this address before
    // restarting — broadcastUserInfoAction reuses a non-terminal pending
    // action across retries (see pendingUserInfoActions doc comment), and
    // that action was built from the OLD name. Relying on the SDK having
    // already marked it `.rejected` (which triggers the same cleanup
    // incidentally) isn't guaranteed for every failure mode that lands here,
    // so clear it explicitly rather than risk silently re-broadcasting stale
    // content under the new name.
    appInitializer.clearPendingUserInfoAction(address.value);

    setPendingRegProfile({ name: newName, language, about, image, encPublicKeys });
    setRegistrationPending(true);
    setRegistrationPhase('init');
    startRegistrationPoll();
  };

  const setRegistrationPending = (val: boolean) => {
    registrationPending.value = val;
    setLSRegPending(val);
  };

  /** Poll blockchain with exponential backoff. Two phases:
   *  Phase 1: Wait for PKOIN (unspents) to arrive, then broadcast UserInfo.
   *  Phase 2: Wait for UserInfo to be confirmed on-chain (getuserstate + Actions status).
   *  Safety bounds: 30-min ACTIVE-time timeout, 15s per-RPC timeout, 5 consecutive errors → stop.
   *
   *  The active-time timeout (via PollTimer) excludes backgrounded intervals —
   *  prevents the "swiped phone for 12h → timeout fires instantly on resume"
   *  bug on Android where setTimeout is throttled but Date.now() still advances. */
  const startRegistrationPoll = () => {
    if (registrationPollTimer) clearTimeout(registrationPollTimer);
    // Supersede any previous poll loop (including one still mid-flight in an
    // awaited RPC — see registrationPollGeneration doc comment above).
    const myGeneration = ++registrationPollGeneration;
    let pollInterval = 3000;
    const MAX_POLL_INTERVAL = 60000;
    let attempt = 0;
    pollTimer = new PollTimer();
    registrationPollAttempt.value = 0;
    let consecutiveErrors = 0;
    // Guards against _registrationPollKick re-entering poll() while a tick
    // from this same loop is still mid-flight (see comment at the check site).
    let pollInFlight = false;
    console.log("[auth] Starting registration poll (phase:", pendingRegProfile.value ? "1-broadcast" : "2-confirm", ")");

    // Wire background pause so the 30-min timeout budget only counts active
    // foreground time. Covers both native (Capacitor App) and web
    // (document.visibilitychange) paths.
    registrationVisibilityHandler = () => {
      if (!pollTimer) return;
      if (typeof document !== "undefined" && document.hidden) {
        pollTimer.pause();
      } else {
        pollTimer.resume();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", registrationVisibilityHandler);
    }
    if (isNative) {
      import("@capacitor/app")
        .then(({ App }) => App.addListener("appStateChange", ({ isActive }) => {
          if (!pollTimer) return;
          if (!isActive) pollTimer.pause();
          else pollTimer.resume();
        }))
        .then((handle) => { registrationAppStateHandle = handle; })
        .catch(() => { /* non-fatal */ });
    }

    if (registrationElapsedInterval) clearInterval(registrationElapsedInterval);
    registrationPollElapsedMs.value = 0;
    registrationElapsedInterval = setInterval(() => {
      registrationPollElapsedMs.value = pollTimer?.elapsed() ?? 0;
    }, 1000);

    // Set initial phase based on current state (handles reload resume)
    if (pendingRegProfile.value) {
      if (registrationPhase.value !== 'init') setRegistrationPhase('init');
    } else {
      if (registrationPhase.value !== 'confirming') setRegistrationPhase('confirming');
    }

    const poll = async () => {
      // A newer poll loop has since started (see registrationPollGeneration
      // doc comment) — this stale loop must not touch shared poll state
      // (attempt/pollInterval/registrationPollTimer belong to the new loop
      // now) or reschedule itself.
      if (myGeneration !== registrationPollGeneration) return;

      if (!address.value) {
        stopRegistrationPoll();
        return;
      }

      // Active-time timeout check (excludes backgrounded periods via PollTimer)
      if (pollTimer && pollTimer.isExpired(REGISTRATION_POLL_TIMEOUT)) {
        console.error("[auth] Registration poll timed out after", REGISTRATION_POLL_TIMEOUT / 1000, "s of active time");
        registrationErrorMessage.value = 'timeout';
        setRegistrationPhase('error');
        stopRegistrationPoll();
        return;
      }

      // _registrationPollKick calls poll() directly without checking whether
      // a previous tick is still mid-flight (registrationPollTimer is only
      // set once a tick finishes, inside schedulePoll) — a blockchain-ws
      // event arriving while a tick is awaiting an RPC would otherwise start
      // a second concurrent tick of the SAME loop, which can broadcast the
      // same UserInfo action twice and hit the Actions SDK collision guard.
      if (pollInFlight) return;
      pollInFlight = true;

      attempt++;
      registrationPollAttempt.value = attempt;
      try {
        try {
          // Phase 1: Broadcast UserInfo once PKOIN arrives
          if (pendingRegProfile.value) {
            // Fresh getuserprofile (update:true) — local SDK cache from login may
            // still hold an empty pre-registration row. If the account is already
            // on-chain, leave step 1 and finish instead of waiting for PKOIN forever.
            const rawProfiles = await withTimeout(
              appInitializer.loadUsersInfoRaw([address.value]),
              RPC_CALL_TIMEOUT,
              "getuserprofile",
            );
            if (rawProfiles.length > 0) {
              // A newer loop may have started during the RPC await above and
              // could itself be mid-completion — avoid a double
              // onRegistrationConfirmed() (redundant profile reload/initMatrix
              // work; correctness is otherwise unaffected since it's the
              // SAME confirmed registration either loop would report).
              if (myGeneration !== registrationPollGeneration) return;
              console.log("[auth] getuserprofile already has account during phase 1 — completing registration");
              setPendingRegProfile(null);
              await onRegistrationConfirmed();
              return;
            }

            // Pin the first attempt to whichever node last told us (via
            // blockchain-ws) that a tx landed for this address — works around
            // node-to-node replication lag right after that event fires.
            // checkUnspents falls back to normal failover on a miss.
            const hasUnspents = await withTimeout(
              appInitializer.checkUnspents(address.value, _lastTxNodeHint),
              RPC_CALL_TIMEOUT,
              "checkUnspents",
            );
            if (hasUnspents) {
              console.log("[auth] PKOIN received, broadcasting UserInfo...");
              setRegistrationPhase('broadcasting');
              try {
                await withTimeout(
                  appInitializer.syncNodeTime(),
                  RPC_CALL_TIMEOUT,
                  "syncNodeTime",
                );
                const { encPublicKeys, image, ...profile } = pendingRegProfile.value;
                // Bypass local getuserprofile cache before broadcast.
                await withTimeout(
                  appInitializer.initializeAndFetchUserData(address.value, undefined, { update: true }),
                  RPC_CALL_TIMEOUT,
                  "initializeAndFetchUserData",
                );
                // Re-check: the awaits above can take seconds, long enough for
                // another loop to have started and already begun broadcasting
                // this same UserInfo action. Racing two broadcasts triggers the
                // Actions SDK's collision guard ("actions_collision" /
                // "did not produce a transaction") — bail and let the newer
                // loop own the broadcast instead.
                if (myGeneration !== registrationPollGeneration) return;

                // registerUserProfile now forces a real send (not just queue) and
                // throws if no txid — pendingRegProfile stays set on failure so
                // the next poll can retry instead of hanging on confirming.
                const { registrationNode } = await appInitializer.registerUserProfile(address.value, profile, encPublicKeys, image);
                registrationFnode = registrationNode;
                console.log("[auth] UserInfo broadcast requested, moving to phase 2 (fnode:", registrationFnode, ")");
                setRegistrationPhase('confirming');
                setPendingRegProfile(null);
                pollInterval = 3000;
                attempt = 0;
              } catch (broadcastErr: unknown) {
                // Check for error code 18 (username taken/invalid) — stop polling and surface error
                const errCode = extractErrorCode(broadcastErr);
                if (errCode === 18) {
                  console.error("[auth] UserInfo broadcast rejected: username taken/invalid (code 18)");
                  setRegistrationPhase('error');
                  registrationUsernameError.value = true;
                  setRegistrationPending(false);
                  stopRegistrationPoll();
                  return;
                }
                // Other broadcast errors — rethrow to be caught by outer catch and retried
                throw broadcastErr;
              }
            } else {
              console.log("[auth] Waiting for PKOIN... (attempt", attempt, ", next in", pollInterval / 1000, "s)");
            }
            consecutiveErrors = 0;
            schedulePoll();
            return;
          }

          // Phase 2: Wait for blockchain confirmation of UserInfo
          const actionsStatus = appInitializer.getAccountRegistrationStatus();
          console.log("[auth] Registration poll — actions:", actionsStatus, "(attempt", attempt, ")");

          // 'undefined_status' = UserInfo action completed but status.value not
          // flipped yet (SDK race). Treat as confirmed — otherwise we spin on
          // step 2 until getuserstate catches up (or forever if it never does).
          if (actionsStatus === 'registered' || actionsStatus === 'undefined_status') {
            if (myGeneration !== registrationPollGeneration) return;
            console.log("[auth] Registration confirmed via Actions system!");
            await onRegistrationConfirmed();
            return;
          }

          const confirmed = await withTimeout(
            appInitializer.checkUserRegistered(address.value, registrationFnode),
            RPC_CALL_TIMEOUT,
            "checkUserRegistered",
          );
          if (confirmed) {
            // Same double-completion guard as above — checkUserRegistered's
            // RPC await is long enough for a newer loop to have taken over.
            if (myGeneration !== registrationPollGeneration) return;
            console.log("[auth] Registration confirmed on blockchain! (fnode:", registrationFnode, ")");
            await onRegistrationConfirmed();
            return;
          }

          consecutiveErrors = 0;
          console.log("[auth] Waiting for blockchain confirmation... (attempt", attempt, ", next in", pollInterval / 1000, "s)");
        } catch (e) {
          consecutiveErrors++;
          console.warn("[auth] Registration poll error (attempt", attempt, ", consecutive:", consecutiveErrors, "):", e);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            console.error("[auth] Too many consecutive poll errors, showing error UI");
            registrationErrorMessage.value = 'network';
            setRegistrationPhase('error');
            stopRegistrationPoll();
            return;
          }
        }
        schedulePoll();
      } finally {
        pollInFlight = false;
      }
    };

    const schedulePoll = () => {
      registrationPollTimer = setTimeout(poll, pollInterval);
      pollInterval = Math.min(pollInterval * 2, MAX_POLL_INTERVAL);
    };

    // Expose a kick that runs the next iteration immediately and resets the
    // backoff. blockchain-ws calls this on inbound block/transaction events.
    _registrationPollKick = () => {
      if (registrationPollTimer) {
        clearTimeout(registrationPollTimer);
        registrationPollTimer = null;
      }
      pollInterval = 3000;
      poll();
    };

    poll();

    async function onRegistrationConfirmed() {
      setRegistrationPhase('done');
      // Keep overlay visible for 1.5s to show success step
      await new Promise(resolve => setTimeout(resolve, 1500));


      try {
        // Snapshot — see fetchUserInfo. Prevents a logout race from writing
        // this account's confirmed profile into a different account's slot.
        const confirmedAddress = address.value!;
        // Always network getuserprofile — local userInfoFull may still hold the
        // empty row cached at login before UserInfo landed on-chain.
        await withTimeout(
          appInitializer.loadUsersInfo([confirmedAddress], { update: true }),
          RPC_CALL_TIMEOUT,
          "onRegistrationConfirmed loadUsersInfo",
        );
        // Bounded like fetchUserInfo (WEE-XX): an unguarded hang here — not just
        // a fast 408 — would keep registrationPending true forever, since the
        // state cleanup below never runs until this settles. That would strand
        // the user on the "Подготовка аккаунта" overlay instead of the chat
        // page's room-list skeleton, but it's the same proxy failure class.
        await withTimeout(
          appInitializer.initializeAndFetchUserData(
            confirmedAddress,
            (data: UserData) => {
              // Defensive guard — see fetchUserInfo for rationale. Without
              // this, a timing quirk in psdk.userInfo.get() (cache miss right
              // after blockchain confirmation) would crash the callback and
              // abort the post-registration flow.
              if (!data) return;
              if (address.value !== confirmedAddress) return;
              // Same merge logic as fetchUserInfo — preserves any cached
              // self-profile (e.g. from pendingRegProfile or a prior session)
              // when Pocketnet returns an empty/stale row right after the
              // confirmation tx propagates (WEE-26).
              const cached = readSelfProfile(confirmedAddress);
              const merged = mergeSelfProfileWithRemote(cached, data);
              setUserInfo(merged);
              writeSelfProfile({
                address: confirmedAddress,
                name: merged.name ?? "",
                about: merged.about ?? "",
                image: merged.image ?? "",
                site: merged.site ?? "",
                language: merged.language ?? "",
                localEditedAt: cached?.localEditedAt ?? 0,
                syncedAt: Date.now(),
              });
              // Sync confirmed profile to userStore so Avatar/BottomTabBar update immediately
              const confirmedKeys = Array.isArray(data.keys)
                ? (data.keys as string[]).filter((k) => typeof k === "string" && !!k)
                : [];
              const confirmedId = (data as { id?: number | string }).id;
              useUserStore().setUser(confirmedAddress, {
                address: confirmedAddress,
                name: merged.name ?? "",
                about: merged.about ?? "",
                image: merged.image ?? "",
                site: merged.site ?? "",
                language: merged.language ?? "",
                keys: confirmedKeys.length > 0 ? confirmedKeys : undefined,
                id: confirmedId,
              });
              if (confirmedKeys.length >= REQUIRED_ENCRYPTION_KEYS && confirmedId != null) {
                writeSelfCryptoIdentity(
                  confirmedAddress,
                  { keys: confirmedKeys, id: confirmedId },
                  REQUIRED_ENCRYPTION_KEYS,
                );
              }
            },
            { update: true },
          ),
          RPC_CALL_TIMEOUT,
          "onRegistrationConfirmed initializeAndFetchUserData",
        );
      } catch (e) {
        console.warn("[auth] initializeAndFetchUserData failed after confirmation, continuing:", e);
        // Non-fatal: user data will be fetched on next sync
      }

      // State cleanup ALWAYS runs, regardless of initializeAndFetchUserData outcome
      setRegistrationPending(false);
      setRegistrationPhase('init'); // Reset phase for clean localStorage state
      stopRegistrationPoll();
      // Registration is confirmed on-chain — safe to drop the seed from
      // sessionStorage (the user already has it in the regular session/auth).
      clearMnemonic();

      if (!matrixReady.value) {
        configureSdkUser(address.value!);
        try {
          await initMatrix();
        } catch (e) {
          console.warn("[auth] Matrix init failed after registration confirmation:", e);
          // Non-fatal: Matrix will retry on next app interaction or reload
        }
      } else {
        // Matrix already marked ready during login, but the empty room-list
        // skeleton may still be waiting for SYNCING (new accounts have no Dexie
        // cache). Kick sync + force a room refresh so ChatSidebar can settle
        // without requiring a page reload.
        const chatStore = useChatStore();
        if (chatStore.isRoomListLoading) {
          try {
            getMatrixClientService().client?.retryImmediately?.();
          } catch (e) {
            console.warn("[auth] retryImmediately after registration failed:", e);
          }
          try {
            chatStore.refreshRoomsNow();
          } catch (e) {
            console.warn("[auth] refreshRoomsNow after registration failed:", e);
          }
        }
      }
    }
  };

  const stopRegistrationPoll = () => {
    // Invalidate the current generation so a poll() call already mid-flight
    // (e.g. awaiting an RPC when cancelRegistration fires) bails before
    // broadcasting instead of racing whatever starts next.
    registrationPollGeneration++;
    if (registrationPollTimer) {
      clearTimeout(registrationPollTimer);
      registrationPollTimer = null;
    }
    if (registrationElapsedInterval) {
      clearInterval(registrationElapsedInterval);
      registrationElapsedInterval = null;
    }
    pollTimer = null;
    _registrationPollKick = null;
    registrationPollAttempt.value = 0;
    registrationPollElapsedMs.value = 0;
    // Tear down background-pause listeners
    if (typeof document !== "undefined" && registrationVisibilityHandler) {
      document.removeEventListener("visibilitychange", registrationVisibilityHandler);
      registrationVisibilityHandler = null;
    }
    if (registrationAppStateHandle) {
      registrationAppStateHandle.remove().catch(() => { /* ignore */ });
      registrationAppStateHandle = null;
    }
  };

  /** Abort an in-progress registration after the user confirms cancel.
   *  Clears all registration LS keys, tears down the poll, and logs out
   *  (session + Dexie + account localStorage) so RegisterPage is reachable. */
  const cancelRegistration = async () => {
    stopRegistrationPoll();
    setRegistrationPending(false);
    setPendingRegProfile(null);
    setRegistrationPhase("init");
    registrationErrorMessage.value = null;
    registrationUsernameError.value = false;
    clearRegistrationState();
    // Drop the queued-but-unresolved UserInfo action so a future registration
    // attempt for this address (unlikely, but possible in the same app
    // session) starts clean instead of reusing a stale action reference.
    if (address.value) appInitializer.clearPendingUserInfoAction(address.value);
    registrationFnode = null;
    await logout();
  };

  /** Retry registration after a timeout or network error.
   *  Clears error state, resets the active-time timeout baseline (so the
   *  previous 30-min budget doesn't carry over), and restarts the blockchain
   *  poll. Without resetStart() a retry would fire the timeout almost
   *  instantly on a user who hit timeout once. */
  const retryRegistration = () => {
    registrationErrorMessage.value = null;
    registrationUsernameError.value = false;
    if (pollTimer) pollTimer.resetStart();
    setRegistrationPhase('init');
    setRegistrationPending(true);
    startRegistrationPoll();
  };

  /** Resume polling on page reload if registration was pending.
   *  First verifies via blockchain RPC that keys are actually missing —
   *  registrationPending may be stale from a previous failed attempt. */
  const resumeRegistrationPoll = async () => {
    if (!registrationPending.value || registrationPollTimer) return;

    // Ensure POCKETNETINSTANCE has user address set
    if (address.value && privateKey.value) configureSdkUser(address.value);

    // Before resuming poll, check if keys are already on blockchain
    // (registrationPending may be stale from a previous session)
    if (address.value) {
      try {
        const rawProfiles = await appInitializer.loadUsersInfoRaw([address.value]);
        const rawProfile = rawProfiles[0];
        if (rawProfile) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rawKeys = (rawProfile as any).k ?? (rawProfile as any).keys ?? "";
          let blockchainKeys: string[] = [];
          if (Array.isArray(rawKeys)) {
            blockchainKeys = rawKeys.filter((k: string) => k);
          } else if (typeof rawKeys === "string" && rawKeys) {
            blockchainKeys = rawKeys.split(",").filter((k: string) => k);
          }
          if (blockchainKeys.length >= 12) {
            console.log("[auth] resumeRegistrationPoll: keys already on blockchain (" + blockchainKeys.length + "), clearing pending state");
            setRegistrationPending(false);
            setPendingRegProfile(null);
            return;
          }
        }
      } catch (e) {
        console.warn("[auth] resumeRegistrationPoll: RPC check failed, resuming poll:", e);
      }
    }

    startRegistrationPoll();
  };

  const clearRegistrationState = () => {
    regMnemonic.value = null;
    regAddress.value = null;
    regPrivateKeyHex.value = null;
    regProxyId.value = null;
    regCaptchaId.value = null;
    regCaptchaDone.value = false;
    registrationFnode = null;
  };

  /** Load a Bastyon post by txid (delegates to AppInitializer RPC + cache) */
  const loadPost = (txid: string) => appInitializer.loadPost(txid);

  /** Load a raw PKOIN transaction by txid (verbose getrawtransaction). */
  const loadTransaction = (txid: string, update = false) => appInitializer.loadTransaction(txid, update);

  /** Fetch the chain tip when nothing has reported it yet (e.g. a transaction
   *  card rendered before the first poll / WS block). */
  const ensureBlockHeight = async (): Promise<number> => {
    if (blockHeight.value > 0) return blockHeight.value;
    noteBlockHeight(await appInitializer.getBlockHeight());
    return blockHeight.value;
  };

  const loadPostComments = (txid: string) => appInitializer.loadPostComments(txid, address.value || undefined);
  const loadCommentsByIds = (ids: string[]) => appInitializer.loadCommentsByIds(ids, address.value || undefined);
  const loadMyPostScore = (txid: string) => appInitializer.loadMyPostScore(txid, address.value!);
  const submitUpvote = (txid: string, value: number) => appInitializer.submitUpvote(txid, value, address.value!);
  const submitComment = (txid: string, message: string, parentId?: string) => appInitializer.submitComment(txid, message, parentId, address.value || undefined);

  /** Get cached user data by raw address */
  const getBastyonUserData = (addr: string) => appInitializer.getUserData(addr);

  const getSubscribesChannels = (addr: string, blockNumber?: number, page?: number, pageSize?: number) =>
    appInitializer.getSubscribesChannels(addr, blockNumber, page, pageSize);

  const getCachedPost = (txid: string) => appInitializer.getCachedPost(txid);
  const cachePost = (raw: Record<string, unknown>) => appInitializer.cachePost(raw);

  /** Load a shared Bastyon collection preview by txid (psdk + cache, without its publications) */
  const loadCollection = (txid: string) => appInitializer.loadCollection(txid);
  const getCachedCollection = (txid: string) => appInitializer.getCachedCollection(txid);

  /** An author's feed page. Profiles that came with it (rpc-ex) fill the user
   *  store for addresses it doesn't know yet — no profile request for the
   *  post author or the last commenter. */
  /** Diagnostics: fetches the address's profile from the chain afresh and logs
   *  the raw getuserprofile row, the SDK profile and its encryption key count. */
  async function logUserProfile(addr: string): Promise<void> {
    try {
      await appInitializer.loadUsersInfo([addr], { update: true });
      const raw = appInitializer.getRawUserProfile(addr);
      const sdk = appInitializer.getUserData(addr);
      const rawKeys = raw?.k ?? raw?.keys;
      const keys = Array.isArray(rawKeys)
        ? rawKeys
        : typeof rawKeys === "string" ? rawKeys.split(",").filter(Boolean) : [];
      console.info("[profile]", addr, {
        registered: raw != null,
        deleted: raw?.deleted === true,
        keysCount: keys.length,
        requiredKeys: REQUIRED_ENCRYPTION_KEYS,
        raw,
        sdk,
      });
    } catch (e) {
      console.warn("[profile] load failed for", addr, e);
    }
  }

  const getProfileFeed = async (
    authorAddress: string,
    options?: { height?: number; startTxid?: string; count?: number },
  ): Promise<unknown[]> => {
    const page = await appInitializer.getProfileFeed(authorAddress, options);
    seedUsersFromFeed(page.users);
    return page.contents;
  };

  function seedUsersFromFeed(rows: Record<string, unknown>[]): void {
    const userStore = useUserStore();
    const fresh = rows
      .map(feedProfileToUser)
      .filter((u): u is User => !!u && !userStore.getUser(u.address));
    if (fresh.length) userStore.setUsers(fresh);
  }

  function setSyncStatusCallback(cb: (state: string, info?: { fromCache?: boolean }) => void) {
    _onSyncStatusCallback = cb;
  }

  /** Add a new account (from AddAccountModal) */
  const addAccount = async (cryptoCredential: string): Promise<{ error: string | null }> => {
    try {
      const keyPair = createKeyPair(cryptoCredential);
      const addr = getAddressFromPubKey(keyPair.publicKey);
      if (!addr) return { error: "Failed to derive address" };

      if (sessionManager.getSession(addr)) {
        return { error: "Account already added" };
      }
      if (sessionManager.getSessions().length >= 5) {
        return { error: "Maximum 5 accounts allowed" };
      }

      const pk = convertToHexString(keyPair.privateKey);
      sessionManager.addSession(addr, pk);
      syncSessionsFromStorage();
      if (!(await keepNewSession(addr))) return { error: tRaw("auth.notSaved") };

      // Switch to the new account
      await switchAccount(addr);

      return { error: null };
    } catch {
      return { error: "Invalid private key or mnemonic" };
    }
  };

  /** Remove a specific account */
  const removeAccount = async (targetAddress: string) => {
    if (targetAddress === activeAddress.value) {
      await logout();
      return;
    }
    // Remove non-active account
    deleteFirstSyncAnswers(targetAddress);
    backgroundSyncManager.stop(targetAddress);
    sessionManager.removeSession(targetAddress);
    syncSessionsFromStorage();
    await sessionsSaved();
  };

  /** Permanently delete the active account, as Pocketnet does (see
   *  runDeleteAccount), then sign out: the Matrix account is gone and the
   *  chain no longer has the profile. A second call joins the running one. */
  let _deleteRun: Promise<void> | null = null;
  const deleteAccount = (onProgress?: (step: DeleteAccountStep) => void): Promise<void> => {
    if (_deleteRun) return _deleteRun;
    const target = activeAddress.value ?? "";
    _deleteRun = runDeleteAccount({
      address: target,
      isRegistered: (a) => appInitializer.checkUserRegistered(a),
      getBalance: () => appInitializer.getActualBalance(),
      removePeertube: async () => {
        const sign = window.POCKETNETINSTANCE?.user.signature;
        if (!sign) throw new Error("no signing key");
        const hosts = await appInitializer.getPeertubeServers();
        return removePeertubeAccount({ hosts, address: target, sign: () => sign("peertube") });
      },
      deactivateMatrix: () => getMatrixClientService().deactivateAccount(),
      deleteOnChain: (a) => appInitializer.deleteAccountOnChain(a),
      onProgress,
    })
      .then(() => logout())
      .finally(() => { _deleteRun = null; });
    return _deleteRun;
  };

  let _switching = false;

  /** Hot-swap to a different account without page reload */
  const switchAccount = async (targetAddress: string) => {
    if (_switching || targetAddress === activeAddress.value) return;
    _switching = true;

    try {
      const targetSession = sessionManager.getSession(targetAddress);
      if (!targetSession) throw new Error("Session not found: " + targetAddress);

      // 1. DEMOTE current — save connection info for background polling
      const currentAddr = activeAddress.value;
      if (currentAddr && matrixReady.value) {
        const matrixService = getMatrixClientService();
        const client = matrixService.client;
        if (client) {
          const syncToken = client.getSyncToken?.() ?? "";
          const accessToken = client.getAccessToken?.() ?? "";
          const homeserverUrl = client.getHomeserverUrl?.() ?? "";
          // Cache connection info for background sync
          if (accessToken && homeserverUrl) {
            sessionManager.updateConnectionInfo(currentAddr, accessToken, homeserverUrl);
          }
          if (syncToken) {
            sessionManager.updateSyncToken(currentAddr, syncToken);
          }
        }

        // Start lightweight poller for the account being demoted
        const savedSession = sessionManager.getSession(currentAddr);
        if (savedSession?.accessToken && savedSession?.homeserverUrl && savedSession?.syncToken) {
          backgroundSyncManager.demote({
            address: currentAddr,
            accessToken: savedSession.accessToken,
            homeserverUrl: savedSession.homeserverUrl,
            syncToken: savedSession.syncToken,
          });
        }
      }

      // 2. CLEANUP current context (no data deletion)
      useChatStore().cleanup();
      useChannelStore().cleanup();
      useCallStore().clearCall();
      useAiChatStore().cleanup();
      // Release the outgoing account's local-ai runtime before the incoming
      // account's ensureClient() opens a new per-account SQLite database —
      // otherwise both accounts' contexts could be live at once (plan §4.2).
      await useLocalAiStore().releaseRuntime().catch(() => { /* releaseRuntime never throws; guard only */ });
      // Stop blockchain WS before Matrix so its handlers can't fire against
      // torn-down stores; initMatrix() below will re-start it for the new account.
      try { blockchainWs.stop(); } catch { /* ignore */ }
      clearWalletRefreshSchedule();
      resetMatrixClientService();
      abandonMatrixStart();
      _matrixStartFailures = 0;
      matrixReady.value = false;
      matrixError.value = null;
      matrixKit.value = null;

      if (pcrypto.value) {
        // destroy() also terminates the crypto worker (per-account key cache)
        pcrypto.value.destroy();
        pcrypto.value = null;
      }

      // Cleanup listeners
      if (_connectivityUnsub) { _connectivityUnsub(); _connectivityUnsub = null; }
      stopMatrixReconnect();
      if (_blockHeightInterval) { clearInterval(_blockHeightInterval); _blockHeightInterval = null; }
      clearPeerKeysRecheck();

      // Close Dexie without deleting
      closeChatDb();
      // Drop the cache singleton too — `initMediaCache` will re-attach
      // to the new user's Dexie after `initChatDb` runs in `initMatrix`.
      closeMediaCache();

      // 3. SWAP active account
      sessionManager.setActive(targetAddress);
      syncSessionsFromStorage();
      userInfo.value = undefined;
      cancelOwnProfileRetry();

      // 4. INIT new context (reuses the existing initMatrix which reads from computed address/privateKey)
      await fetchUserInfo();
      await initMatrix();

      // 5. Bind per-account localStorage keys (pinned/muted rooms)
      useChatStore().bindAccountKeys(targetAddress);

      // Stop lightweight poller for the newly active account
      backgroundSyncManager.promote(targetAddress);

    } catch (e) {
      console.error("[auth] switchAccount failed:", e);
      matrixError.value = String(e);
    } finally {
      _switching = false;
    }
  };

  return {
    address,
    activeAddress,
    sessions,
    isMultiAccount,
    inactiveAccounts,
    addAccount,
    removeAccount,
    deleteAccount,
    switchAccount,
    forgetKeysWhileLocked,
    resumeAfterUnlock,
    syncSessionsFromStorage,
    /** Get unread count for a background account */
    getBackgroundUnreadCount: (addr: string) => backgroundSyncManager.getUnreadCount(addr),
    clearRegistrationState,
    editUserData,
    fetchCaptcha,
    fetchUserInfo,
    hasCachedOwnProfile,
    findRegistrationProxy,
    generateRegistrationKeys,
    hydrateLocalAliasesEarly,
    cachePost,
    getCachedPost,
    getCachedCollection,
    getBastyonUserData,
    getProfileFeed,
    getSubscribesChannels,
    initMatrix,
    isAuthenticated,
    isEditingUserData,
    isLoggingIn,
    loadCollection,
    loadMyPostScore,
    loadPost,
    loadTransaction,
    blockHeight,
    ensureBlockHeight,
    loadPostComments,
    loadCommentsByIds,
    loadUsersInfo: (addresses: string[], options?: { update?: boolean }) =>
      appInitializer.loadUsersInfo(addresses, options),
    logUserProfile,
    login,
    logout,
    matrixError,
    matrixKit,
    matrixReady,
    pcrypto,
    privateKey,
    regAddress,
    regCaptchaDone,
    regMnemonic,
    regProxyId,
    /** Restore an interrupted mnemonic (e.g. from sessionStorage after unmount).
     *  Updates both the Vue ref and sessionStorage so the seed survives the
     *  next unmount too. Caller is responsible for sourcing a trusted value. */
    setRegMnemonic: (m: string) => { regMnemonic.value = m; saveMnemonic(m); },
    cancelRegistration,
    canCancelRegistration,
    checkUsername,
    register,
    registrationErrorMessage,
    registrationPending,
    registrationPhase,
    registrationPollAttempt,
    registrationPollElapsedMs,
    registrationUsernameError,
    requestRegistrationFunding,
    resumeRegistrationPoll,
    retryRegistration,
    retryRegistrationWithNewName,
    setSyncStatusCallback,
    submitCaptcha,
    submitComment,
    submitUpvote,
    userInfo,
    republishKeysFromUi,
    likelyBastyonUser
  };
});
