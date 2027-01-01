import { PushNotifications } from '@capacitor/push-notifications';
import type { PluginListenerHandle } from '@capacitor/core';
import { isIOS, isNative } from '@/shared/lib/platform';
import { PushData, type PushPayload } from './push-data-plugin';
import { isIncomingCallsEnabled, syncIncomingCallsSettingToNative } from './incoming-calls-setting';
import { IOSVoIPPush, type ApsEnvironment } from './ios-voip-push';
import { shouldRingForCallPush } from './call-push-dedup';
import {
  CALL_HANGUP_PUSH_RULE_ID,
  CALL_HANGUP_PUSH_RULE_KIND,
  buildCallHangupPushRule,
  callHangupRuleSince,
  findCallHangupPushRule,
} from './call-hangup-push-rule';
import {
  CALL_SELECT_ANSWER_PUSH_RULE_ID,
  CALL_SELECT_ANSWER_PUSH_RULE_KIND,
  buildCallSelectAnswerPushRule,
  callSelectAnswerRuleSince,
  findCallSelectAnswerPushRule,
} from './call-select-answer-push-rule';
import { tRaw } from '@/shared/lib/i18n';
import { isAppLocked } from '@/shared/lib/app-lock';
import { chatPrivacy, nameToShow } from '@/shared/lib/notifications/chat-privacy';
import { buildMessageNotificationContent } from '@/shared/lib/notifications/message-notification-content';
import { interopLog } from '@/shared/lib/interop';

/**
 * Sygnal `app_id` per platform. Pushers of several devices coexist on the
 * same Matrix account, under one app_id when they are the same platform, so
 * a device only removes pushers with its own earlier tokens (see
 * {@link isStalePusherEntry} and {@link isLegacyPusherEntry}), never "same
 * app_id, other token": that was every other phone of the account.
 *
 * The app_id picks the Firebase project Sygnal sends through, and it must
 * match the native configs (`google-services.json`, `GoogleService-Info.plist`):
 * `fortaandroid`/`fortaios` are the old `forta-chat` project. The move to
 * `fortachat` (`fortaandroid2`/`fortaios2`) is on hold, see
 * docs/plans/2026-10-14-firebase-fortachat-migration.md. When it lands, the old
 * pusher stays for installs that have not updated; an updated device removes
 * its own (see {@link isLegacyPusherEntry}).
 *
 * iOS uses TWO pushers in parallel:
 *   - `fortaios`     → regular APNs (FCM token) for non-call notifications.
 *   - `fortaios.voip` → APNs VoIP class (PushKit token) for `m.call.invite`
 *                      events only. Apple guidelines forbid using PushKit
 *                      for anything else, so Sygnal is configured to route
 *                      only `msg_type == m.call.invite[.video]` to this
 *                      pusher (see SYGNAL-CONFIG-REQUEST.md).
 */
export const PUSHER_APP_ID_IOS = 'fortaios';
export const PUSHER_APP_ID_IOS_VOIP = 'fortaios.voip';
/** VoIP pusher of a build installed from Xcode: its PushKit token is valid on
 *  the APNs sandbox only, which Sygnal reaches through a separate pushkin. */
export const PUSHER_APP_ID_IOS_VOIP_SANDBOX = 'fortaios.voip.sandbox';
export const PUSHER_APP_ID_ANDROID = 'fortaandroid';
const SYGNAL_PUSH_URL = 'https://matrix.pocketnet.app/_matrix/push/v1/notify';

export interface PusherPayload {
  pushkey: string;
  kind: 'http';
  app_id: string;
  app_display_name: string;
  device_display_name: string;
  lang: string;
  data: { url: string };
}

/**
 * Build the per-platform pusher payload. Pure function — exported for unit
 * tests. iOS flows through Firebase iOS SDK → APNs (Apple delivers via Sygnal
 * with `app_id: fortaios`). Android flows through FCM directly.
 */
export function buildPusherPayload(token: string, opts: { isIOS: boolean }): PusherPayload {
  return {
    pushkey: token,
    kind: 'http',
    app_id: opts.isIOS ? PUSHER_APP_ID_IOS : PUSHER_APP_ID_ANDROID,
    app_display_name: 'Forta Chat',
    device_display_name: opts.isIOS ? 'iOS' : 'Android',
    lang: 'en',
    data: { url: SYGNAL_PUSH_URL },
  };
}

/**
 * Build the iOS VoIP pusher payload (PushKit). The pushkey is the VoIP
 * push token from `PKPushRegistry`, which is DIFFERENT from the regular
 * APNs/FCM token used by {@link buildPusherPayload}. Sygnal routes only
 * `m.call.invite[.video]` events to this pusher and uses APNs VoIP class
 * instead of normal-priority APNs so the OS wakes the app even from cold.
 *
 * The app_id follows the token's APNs server ({@link ApsEnvironment}).
 *
 * Pure function — exported for unit tests. The returned `device_display_name`
 * is intentionally distinct from the regular `'iOS'` pusher so the user
 * can tell them apart in `getPushers()` listings.
 */
export function buildVoipPusherPayload(
  voipToken: string,
  environment: ApsEnvironment = 'production',
): PusherPayload {
  return {
    pushkey: voipToken,
    kind: 'http',
    app_id: environment === 'sandbox' ? PUSHER_APP_ID_IOS_VOIP_SANDBOX : PUSHER_APP_ID_IOS_VOIP,
    app_display_name: 'Forta Chat',
    device_display_name: 'iOS (VoIP)',
    lang: 'en',
    data: { url: SYGNAL_PUSH_URL },
  };
}

/**
 * Decide whether a pusher entry from `getPushers()` is stale and should be
 * removed: same `app_id` as ours, a different `pushkey`, and that pushkey was
 * registered by this install before (a rotated token). Pushers are per user,
 * not per device: a pushkey this install never registered belongs to another
 * phone on the same account, and deleting it — what the bare app_id match
 * did — silenced calls and notifications there until it restarted and deleted
 * ours in turn. Tokens that die without us are reported dead by the push
 * gateway and removed by the homeserver.
 */
export function isStalePusherEntry(
  p: { app_id?: string; pushkey?: string },
  currentAppId: string,
  currentToken: string,
  ownPreviousPushkeys: readonly string[],
): boolean {
  return (
    p.app_id === currentAppId &&
    p.pushkey !== currentToken &&
    typeof p.pushkey === 'string' &&
    ownPreviousPushkeys.includes(p.pushkey)
  );
}

const OWN_PUSHKEYS_LIMIT = 5;
const ownPushkeysStorageKey = (appId: string) => `forta-chat:push_own_pushkeys:${appId}`;

/** Pushkeys this install registered for `appId`, newest last. */
export function ownPushkeys(appId: string): string[] {
  try {
    const raw = localStorage.getItem(ownPushkeysStorageKey(appId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** Remember a pushkey this install registered, so a later rotation can clean it up. */
export function rememberOwnPushkey(appId: string, pushkey: string): void {
  try {
    const keys = ownPushkeys(appId).filter((k) => k !== pushkey);
    keys.push(pushkey);
    localStorage.setItem(ownPushkeysStorageKey(appId), JSON.stringify(keys.slice(-OWN_PUSHKEYS_LIMIT)));
  } catch {
    // Best effort: without the list a rotated token is left for the gateway to expire.
  }
}

/**
 * Whether a pusher entry is this device's own older pusher, under any app_id:
 * the one for a token this device registered before (native's replaced FCM
 * token, or the last pushkey stored in {@link OWN_PUSHKEY_KEY} /
 * {@link OWN_VOIP_PUSHKEY_KEY}). Moving to a new Firebase project changes both
 * the token and the app_id (`fortaandroid` → `fortaandroid2`), so
 * {@link isStalePusherEntry} never matches it, and left alone it doubles every
 * push.
 *
 * Pushers with tokens this device never had belong to other devices of the
 * account and stay. A dead one (app reinstalled, data cleared) goes by
 * itself: FCM/APNs reject its token and the homeserver drops the pusher.
 */
export function isLegacyPusherEntry(
  p: { pushkey?: string },
  legacyToken: string | null,
  currentToken: string,
): boolean {
  return !!legacyToken && legacyToken !== currentToken && p.pushkey === legacyToken;
}

/** localStorage: the pushkey this device last registered, per pusher kind.
 *  The next registration with another token removes that pusher. */
export const OWN_PUSHKEY_KEY = 'push_own_pushkey';
export const OWN_VOIP_PUSHKEY_KEY = 'push_own_voip_pushkey';

function readOwnPushkey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // localStorage may be unavailable in degraded WebViews
  }
}

function writeOwnPushkey(key: string, token: string): void {
  try {
    localStorage.setItem(key, token);
  } catch {
    /* non-fatal: the old pusher then lives until FCM/APNs reject it */
  }
}

/**
 * Whether the JS-side `tryDecryptAndReplace` flow should run.
 *
 * Android: yes. The native PushDataPlugin shows a placeholder notification
 * on receive, and JS later replaces its title/body once Matrix sync delivers
 * and decrypts the event.
 *
 * iOS: no. The Notification Service Extension (Step 7) renders the final
 * notification at delivery time, and iOS forbids editing notifications that
 * are already on screen. Running the JS replacement path would do work for
 * no observable effect.
 */
export function shouldRunJsPushDecryption(opts: { isIOS: boolean }): boolean {
  return !opts.isIOS;
}

/** Logout waits no longer than this for the homeserver: offline it would hang. */
export const LOGOUT_UNREGISTER_TIMEOUT_MS = 3_000;

interface PusherClient {
  setPusher(pusher: { app_id: string; pushkey: string; kind: string | null }): Promise<unknown>;
  getPushers(): Promise<{ pushers: Array<{ app_id: string; pushkey: string; kind: string | null }> }>;
  getUserId?(): string | null;
}

class PushService {
  private fcmToken: string | null = null;
  private voipToken: string | null = null;
  private voipEnvironment: ApsEnvironment = 'production';
  /** The last FCM token deletion; the next register() waits for it, or a quick
   *  login could register the very token that is being deleted. */
  private tokenReset: Promise<unknown> = Promise.resolve();
  private listeners: Promise<PluginListenerHandle>[] = [];
  private matrixClient: any = null;
  private onCallPush: ((data: { callId: string; callerName: string; roomId: string; hasVideo: boolean }) => void) | null = null;
  private getRoomInfo: ((roomId: string) => { roomName: string; isGroup?: boolean } | null) | null = null;
  private getActiveRoomId: (() => string | null) | null = null;
  private getAllRoomNames: (() => Record<string, string>) | null = null;
  private getAllSenderNames: (() => Record<string, string> | Promise<Record<string, string>>) | null = null;
  /** Profile name for a Matrix user id when the room has no member for
   *  them (lazy-loaded members); null when unknown. */
  private getSenderName: ((matrixUserId: string) => string | null) | null = null;
  /** roomId -> isGroup. Mirrored into native storage next to the room-name
   *  cache so the cold-start notification (WebView not alive, JS never runs)
   *  can still mark a push as coming from a group chat. */
  private getAllGroupRooms: (() => Record<string, boolean>) | null = null;
  /** Callback to optimistically update room preview in Dexie when push arrives.
   *  Wired from auth store after ChatDbKit is initialized. */
  private optimisticRoomUpdate: ((roomId: string, preview: string, timestamp: number, senderId?: string, eventId?: string) => Promise<boolean>) | null = null;

  setCallHandler(handler: typeof this.onCallPush) {
    this.onCallPush = handler;
  }

  setRoomInfoGetter(getter: typeof this.getRoomInfo) {
    this.getRoomInfo = getter;
  }

  setActiveRoomGetter(getter: () => string | null) {
    this.getActiveRoomId = getter;
  }

  setAllRoomNamesGetter(getter: () => Record<string, string>) {
    this.getAllRoomNames = getter;
  }

  setAllSenderNamesGetter(getter: NonNullable<typeof this.getAllSenderNames>) {
    this.getAllSenderNames = getter;
  }

  setSenderNameGetter(getter: (matrixUserId: string) => string | null) {
    this.getSenderName = getter;
  }

  setAllGroupRoomsGetter(getter: () => Record<string, boolean>) {
    this.getAllGroupRooms = getter;
  }

  /** Set the callback for optimistic room preview updates from push notifications.
   *  Called from auth store once ChatDbKit is ready. */
  setOptimisticRoomUpdater(updater: typeof this.optimisticRoomUpdate) {
    this.optimisticRoomUpdate = updater;
  }

  /** What native already got in this session. It merges and keeps the entries. */
  private sentToNative = {
    roomNames: new Map<string, string>(),
    groupRooms: new Map<string, boolean>(),
    senderNames: new Map<string, string>(),
  };
  private senderNamesSync: Promise<void> | null = null;
  private senderNamesStale = false;

  /**
   * Hand native the entries it does not have yet. A start syncs these maps up
   * to three times within seconds (Matrix client ready, chats loaded, FCM
   * token); with thousands of chats each full copy is close to a megabyte.
   * An entry that is gone, as with a hidden chat, is sent anew when it is back:
   * native has been told to forget it.
   */
  private async sendNews<T>(
    known: Record<string, T>,
    sent: Map<string, T>,
    send: (news: Record<string, T>) => Promise<void>,
  ): Promise<void> {
    const news: Record<string, T> = {};
    for (const key of [...sent.keys()]) if (!(key in known)) sent.delete(key);
    for (const key of Object.keys(known)) {
      if (sent.get(key) !== known[key]) news[key] = known[key];
    }
    const keys = Object.keys(news);
    if (keys.length === 0) return;
    // Noted before the call returns: the next sync may start meanwhile.
    for (const key of keys) sent.set(key, news[key]);
    try {
      await send(news);
    } catch (e) {
      for (const key of keys) sent.delete(key);
      throw e;
    }
  }

  /** Push all known room names to native SharedPreferences for offline display */
  async syncRoomNamesToNative(): Promise<void> {
    try {
      await this.sendNews(this.getAllRoomNames?.() ?? {}, this.sentToNative.roomNames, (rooms) =>
        PushData.cacheRoomNames({ rooms }));
    } catch (e) {
      console.warn('[PushService] Failed to sync room names to native:', e);
    }
    // Group flags ride along with the names: both are read by the same
    // native notification builder, and every existing caller of this method
    // is exactly the moment when the room list is fresh.
    await this.syncGroupRoomsToNative();
  }

  /**
   * Push the roomId -> isGroup map to native storage.
   *
   * The push payload carries no "this is a group chat" signal, so the
   * cold-start notification (built in Kotlin / in the iOS NSE, before any JS
   * runs) has no way to tell a group message from a direct one. Mirroring the
   * flag the app already has in Dexie is what lets both native renderers put
   * the group name in the title.
   *
   * Older native builds do not implement `cacheGroupRooms`; the rejected call
   * is swallowed and the notification simply keeps its previous layout.
   */
  async syncGroupRoomsToNative(): Promise<void> {
    if (!this.getAllGroupRooms) return;
    try {
      await this.sendNews(this.getAllGroupRooms(), this.sentToNative.groupRooms, (rooms) =>
        PushData.cacheGroupRooms({ rooms }));
    } catch (e) {
      console.warn('[PushService] Failed to sync group rooms to native:', e);
    }
  }

  /**
   * Push the known sender display names to native SharedPreferences. They are
   * collected in portions, so calls that meet share one more pass.
   */
  syncSenderNamesToNative(): Promise<void> {
    this.senderNamesStale = true;
    this.senderNamesSync ??= this.sendSenderNames();
    return this.senderNamesSync;
  }

  private async sendSenderNames(): Promise<void> {
    while (this.senderNamesStale) {
      this.senderNamesStale = false;
      try {
        await this.sendNews(await this.getAllSenderNames?.() ?? {}, this.sentToNative.senderNames, (senders) =>
          PushData.cacheSenderNames({ senders }));
      } catch (e) {
        console.warn('[PushService] Failed to sync sender names to native:', e);
      }
    }
    this.senderNamesSync = null;
  }

  /** Retry budget for setPusher. With 3 attempts and exponential backoff
   *  (1s, 2s, 4s) we cover transient network blips and short Matrix homeserver
   *  hiccups without blocking the boot path for more than ~7 seconds. */
  private static readonly PUSHER_REGISTER_RETRIES = 3;

  /** WEE-11 / forta-bugs#686: short pause before the FAST PATH fetch so the
   *  homeserver has time to index the event the FCM push referred to.
   *  Cold-start pushes often arrive ahead of indexing; without the grace the
   *  targeted fetch 404s, we fall through to the 15s timeline-wait, and the
   *  user keeps staring at the raw Matrix ID. 500ms is well below the push
   *  UX budget (total path stays under 1.5s) and well above measured
   *  homeserver indexing latency. */
  private static readonly TARGETED_FETCH_GRACE_MS = 500;

  private sessionGuard(): () => boolean {
    const client = this.matrixClient;
    const session = this.listeners;
    return () => this.matrixClient === client && this.listeners === session;
  }

  private releaseListeners(): void {
    const handles = this.listeners;
    this.listeners = [];
    void Promise.allSettled(handles.map(async handle => (await handle).remove()));
  }

  /** A DELETE may finish after a native token has rotated back to its key or
   *  a new account already registered that key. Restore the current owner. */
  private async removePusher(client: PusherClient, pusher: { app_id: string; pushkey: string; kind: string | null }): Promise<void> {
    await client.setPusher({ ...pusher, kind: null });
    const active = this.matrixClient;
    if (!active) return;
    if (pusher.pushkey === this.fcmToken && pusher.app_id === buildPusherPayload(pusher.pushkey, { isIOS }).app_id) {
      await this.registerPusher(active, pusher.pushkey);
    } else if (pusher.pushkey === this.voipToken &&
        pusher.app_id === buildVoipPusherPayload(pusher.pushkey, this.voipEnvironment).app_id) {
      await this.registerVoipPusher(active, pusher.pushkey, this.voipEnvironment);
    }
  }

  /** Sleep helper kept inline to avoid a util import for one call site. */
  private static sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private async registerPusher(matrixClient: PusherClient, token: string): Promise<void> {
    if (!matrixClient || this.matrixClient !== matrixClient) return;
    this.fcmToken = token;
    const session = this.sessionGuard();
    const current = () => session() && this.fcmToken === token;
    const payload = buildPusherPayload(token, { isIOS });
    if (!await this.putWithRetry(matrixClient, payload, current, true) || !current()) return;
    try {
      const dead = JSON.parse(localStorage.getItem('push_pusher_dead_letter') ?? 'null') as { token?: string } | null;
      if (dead?.token === token) localStorage.removeItem('push_pusher_dead_letter');
    } catch { /* localStorage may be unavailable */ }
    const legacy = await this.confirmPusherRegistered(token);
    if (current()) await this.cleanPreviousPushers(matrixClient, payload, OWN_PUSHKEY_KEY, legacy, current);
  }

  private async putWithRetry(client: PusherClient, payload: PusherPayload, current: () => boolean, regular: boolean): Promise<boolean> {
    for (let attempt = 1; current(); attempt++) {
      try {
        await client.setPusher(payload);
        if (!current()) {
          await this.takeBackLatePusher(client, payload);
          return false;
        }
        // Also remember a newly live token when a later listing/removal fails.
        rememberOwnPushkey(payload.app_id, payload.pushkey);
        return true;
      } catch (error) {
        if (!current()) return false;
        if (attempt === PushService.PUSHER_REGISTER_RETRIES) {
          console.error('[PushService] Pusher registration failed:', error);
          if (regular) {
            try {
              localStorage.setItem('push_pusher_dead_letter', JSON.stringify({ token: payload.pushkey, at: Date.now(), error: String(error) }));
            } catch { /* localStorage may be unavailable */ }
          }
          return false;
        }
        await PushService.sleep(1000 * 2 ** (attempt - 1));
      }
    }
    return false;
  }

  private async cleanPreviousPushers(client: PusherClient, payload: PusherPayload, storageKey: string, legacyToken: string | null, current: () => boolean): Promise<void> {
    const previous = ownPushkeys(payload.app_id);
    const previousToken = readOwnPushkey(storageKey);
    try {
      const { pushers } = await client.getPushers();
      for (const p of pushers) {
        if (!current()) return;
        if (isStalePusherEntry(p, payload.app_id, payload.pushkey, previous) ||
            isLegacyPusherEntry(p, previousToken, payload.pushkey) ||
            isLegacyPusherEntry(p, legacyToken, payload.pushkey)) {
          await this.removePusher(client, p);
        }
      }
      if (!current()) return;
      writeOwnPushkey(storageKey, payload.pushkey);
      if (legacyToken) await PushData.clearLegacyFcmToken({ token: legacyToken });
    } catch (error) {
      console.warn('[PushService] Could not clean stale pushers:', error);
    }
  }

  /**
   * Android: tell native the pusher for `token` is live, so it starts dropping
   * pushes from the old Firebase project, and get back the token of this
   * device's older pusher to remove. Null on iOS, with no older pusher, or when
   * native lacks the method.
   */
  private async confirmPusherRegistered(token: string): Promise<string | null> {
    if (isIOS) return null;
    try {
      const { legacyToken } = await PushData.onPusherRegistered({ token });
      return legacyToken ?? null;
    } catch (e) {
      console.warn('[PushService] onPusherRegistered failed:', e);
      return null;
    }
  }

  /**
   * Install the account's `m.call.hangup` push rule when it is missing, so a caller's
   * hangup reaches this phone while the app is dead (`call-hangup-push-rule.ts`). A
   * rule already there is left alone, even one the user disabled. Best effort: without
   * it a call whose caller hung up rings out its 30 s, as before.
   */
  private async ensureCallHangupPushRule(matrixClient: any): Promise<void> {
    try {
      let rules: unknown = await matrixClient.getPushRules();
      if (this.matrixClient !== matrixClient) return;
      if (!findCallHangupPushRule(rules)) {
        await matrixClient.addPushRule(
          'global',
          CALL_HANGUP_PUSH_RULE_KIND,
          CALL_HANGUP_PUSH_RULE_ID,
          buildCallHangupPushRule(),
        );
        // addPushRule leaves client.pushRules stale, and the unread badge reads it.
        if (this.matrixClient !== matrixClient) return;
        rules = await matrixClient.getPushRules();
        if (this.matrixClient !== matrixClient) return;
        console.info('[PushService] Call hangup push rule added');
      }
      // Date the rule on this device now, before the first hangup it counts arrives.
      callHangupRuleSince(matrixClient.getUserId?.() ?? '', rules, Date.now(), localStorage);
    } catch (e) {
      console.warn('[PushService] Could not ensure the call hangup push rule:', e);
    }
  }

  /**
   * The same for `m.call.select_answer`, so a phone ringing behind a frozen page stops once
   * another device of the account answers (`call-select-answer-push-rule.ts`). Android
   * only: its push handler is the one that acts on it, and tells an answer made on this
   * phone from one made elsewhere.
   */
  private async ensureCallSelectAnswerPushRule(matrixClient: any): Promise<void> {
    if (isIOS) return;
    try {
      let rules: unknown = await matrixClient.getPushRules();
      if (this.matrixClient !== matrixClient) return;
      if (!findCallSelectAnswerPushRule(rules)) {
        await matrixClient.addPushRule(
          'global',
          CALL_SELECT_ANSWER_PUSH_RULE_KIND,
          CALL_SELECT_ANSWER_PUSH_RULE_ID,
          buildCallSelectAnswerPushRule(),
        );
        if (this.matrixClient !== matrixClient) return;
        rules = await matrixClient.getPushRules();
        if (this.matrixClient !== matrixClient) return;
        console.info('[PushService] Call select_answer push rule added');
      }
      callSelectAnswerRuleSince(matrixClient.getUserId?.() ?? '', rules, Date.now(), localStorage);
    } catch (e) {
      console.warn('[PushService] Could not ensure the call select_answer push rule:', e);
    }
  }

  /**
   * Remove a pusher a signed-out client registered after its logout. Not when
   * the returning session of the same account already uses or may receive
   * the same pushkey. Never throws.
   */
  private async takeBackLatePusher(staleClient: PusherClient, payload: PusherPayload): Promise<void> {
    const shouldRemove = () => {
      const active = this.matrixClient;
      const isRegular = payload.app_id === PUSHER_APP_ID_ANDROID || payload.app_id === PUSHER_APP_ID_IOS;
      const ownedToken = isRegular ? this.fcmToken : this.voipToken;
      const ownedApp = isRegular ? payload.app_id : buildVoipPusherPayload('', this.voipEnvironment).app_id;
      if (active === staleClient) return ownedToken !== payload.pushkey || ownedApp !== payload.app_id;
      const user = active?.getUserId?.();
      // A returning session may still be waiting for its first native token.
      return !user || user !== staleClient.getUserId?.() || (!!ownedToken && (ownedToken !== payload.pushkey || ownedApp !== payload.app_id));
    };
    try {
      if (shouldRemove()) await this.removePusher(staleClient, payload);
    } catch (e) {
      console.warn('[PushService] Could not take back a pusher registered after logout:', e);
    }
  }

  /**
   * Register the iOS VoIP (PushKit) pusher for `m.call.invite` events.
   *
   * Idempotent: safe to call on every `voipTokenReceived` event including
   * rotations. Removes the VoIP pusher of this device's previous token
   * ({@link OWN_VOIP_PUSHKEY_KEY}); pushers of other iPhones of the account
   * stay. A reinstall's dead pusher goes once APNs rejects its token.
   */
  private async registerVoipPusher(
    matrixClient: any,
    voipToken: string,
    environment: ApsEnvironment = 'production',
  ): Promise<void> {
    // Not for a client that is no longer signed in: logout can land while
    // init() awaits the VoIP token (review 2026-10-08, P2).
    if (!matrixClient || this.matrixClient !== matrixClient) return;
    this.voipToken = voipToken;
    this.voipEnvironment = environment;
    const payload = buildVoipPusherPayload(voipToken, environment);
    const session = this.sessionGuard();
    const current = () => session() && this.voipToken === voipToken && this.voipEnvironment === environment;
    if (await this.putWithRetry(matrixClient, payload, current, false) && current()) {
      await this.cleanPreviousPushers(matrixClient, payload, OWN_VOIP_PUSHKEY_KEY, null, current);
    }
  }

  /**
   * Wait for the event to arrive via sync and be decrypted by the SDK,
   * then replace the native notification with the decrypted content.
   *
   * iOS no-op: the Notification Service Extension (Step 7) produces the
   * final user-facing notification at delivery time, and iOS does not
   * allow editing already-shown notifications. Skipping the decrypt+replace
   * dance avoids a redundant Matrix fetch and removes the only Android-only
   * code path from the iOS push pipeline.
   */
  private async tryDecryptAndReplace(data: PushPayload): Promise<void> {
    if (!shouldRunJsPushDecryption({ isIOS })) return;
    const { room_id: roomId, event_id: eventId } = data;
    if (!roomId || !this.matrixClient) return;
    const current = this.sessionGuard();

    try {
      // 1. Already in timeline?
      const existing = this.findDecryptedEvent(roomId, eventId);
      if (existing) {
        await this.replaceNotification(roomId, eventId, existing);
        return;
      }

      // 2. FAST PATH: targeted fetch with a short grace delay.
      // WEE-11 / forta-bugs#686: homeserver event indexing can lag the FCM
      // delivery by ~200-500ms — fetching the event_id immediately returns
      // 404 and we fall through to the 15s timeline-wait path, leaving the
      // raw-Matrix-ID title on screen. A small grace gives the homeserver
      // time to index the event before we ask for it.
      if (eventId) {
        const fetched = await this.tryTargetedFetch(roomId, eventId, {
          graceMs: PushService.TARGETED_FETCH_GRACE_MS,
        });
        if (!current()) return;
        if (fetched) {
          await this.replaceNotification(roomId, eventId, fetched);
          return;
        }
      }

      // 3. SLOW PATH: wait for sync
      const result = await this.waitForDecryptedEvent(roomId, eventId, 15000);
      if (!result || !current()) return;
      await this.replaceNotification(roomId, eventId, result);
    } catch (e) {
      console.warn('[PushService] Decrypt failed, keeping native notification:', e);
    }
  }

  /**
   * Extract message from a directly-fetched event.
   *
   * `opts.graceMs` (WEE-11 / forta-bugs#686): wait this long before issuing
   * the fetch so the homeserver has time to index the event the push
   * referred to. Without the grace, cold-start pushes routinely 404 on the
   * first hit and we fall through to the slow timeline-wait path, leaving
   * the raw Matrix ID visible as the notification title for 15s.
   */
  private async tryTargetedFetch(
    roomId: string,
    eventId: string,
    opts: { graceMs?: number } = {},
  ): Promise<{ senderName: string; body: string } | null> {
    try {
      const current = this.sessionGuard();
      const graceMs = opts.graceMs ?? 0;
      if (graceMs > 0) {
        await PushService.sleep(graceMs);
      }
      const { getMatrixClientService } = await import("@/entities/matrix/model/matrix-client");
      if (!current()) return null;
      const matrixService = getMatrixClientService();
      const raw = await matrixService.fetchRoomEvent(roomId, eventId);
      if (!raw || !current()) return null;

      if (raw.type === "m.room.message") {
        const content = raw.content as Record<string, unknown>;
        const body = content?.body;
        if (body && typeof body === "string") {
          // Skip if body is still ciphertext (base64 blob — Bastyon E2EE wraps
          // encrypted payloads inside m.room.message with a base64-encoded body)
          if (/^[A-Za-z0-9+/]{50,}={0,2}$/.test(body)) return null;
          // Resolve display name from room member state instead of raw matrix ID
          const senderId = raw.sender as string;
          const room = this.matrixClient?.getRoom(roomId);
          const member = room?.getMember(senderId);
          // Without a Matrix displayname the SDK names a member by their user id.
          const memberName = member?.name && member.name !== senderId ? member.name : null;
          const senderName = memberName || this.getSenderName?.(senderId) || senderId || tRaw('push.unknownSender');
          return { senderName, body: this.formatBody(content) };
        }
      }
      // Encrypted messages need SDK decryption — fall through
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Replace native notification with decrypted content.
   * Uses native PushDataPlugin.replaceNotificationContent() instead of
   * Capacitor LocalNotifications.schedule() — this keeps the native PendingIntent
   * with push_room_id/push_event_id extras, ensuring tap navigation works
   * consistently (including cold-start via bufferPushIntent).
   */
  private async replaceNotification(
    roomId: string,
    eventId: string | undefined,
    result: { senderName: string; body: string },
  ): Promise<void> {
    // The native notification already says as much as may be said.
    if (chatPrivacy(roomId) !== 'full') return;
    // Group chats get the room name as the title and the author folded into
    // the body — without it a group push is indistinguishable from a DM.
    const room = this.getRoomInfo?.(roomId) ?? null;
    const { title, body } = buildMessageNotificationContent({
      senderName: result.senderName,
      roomName: room?.roomName,
      isGroup: room?.isGroup === true,
      body: result.body,
      fallbackTitle: tRaw('push.newMessage'),
    });
    await PushData.replaceNotificationContent({
      roomId,
      eventId,
      title,
      body,
    });
  }

  /**
   * Wait for a decrypted event to appear in the room timeline.
   * Sync delivers the event → SDK decrypts it → Event.decrypted fires.
   */
  private waitForDecryptedEvent(
    roomId: string,
    eventId: string | undefined,
    timeoutMs: number,
  ): Promise<{ senderName: string; body: string } | null> {
    return new Promise((resolve) => {
      const client = this.matrixClient;
      const current = this.sessionGuard();
      if (!client) { resolve(null); return; }

      // First check if event is already in timeline (sync may have beaten the push)
      const existing = this.findDecryptedEvent(roomId, eventId);
      if (existing) { resolve(existing); return; }

      let resolved = false;
      const cleanup = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        client.removeListener('Room.timeline', onTimeline);
        client.removeListener('Event.decrypted', onDecrypted);
      };

      const tryExtract = (event: any): { senderName: string; body: string } | null => {
        const evId = event.getId?.();
        const evType = event.getType?.();
        if (eventId && evId !== eventId) return null;
        if (evType !== 'm.room.message') return null;
        if (event.isDecryptionFailure?.()) return null;
        const content = event.getContent?.();
        const body = content?.body;
        if (!body || typeof body !== 'string') return null;
        // Skip if body is still ciphertext (base64 blob)
        if (/^[A-Za-z0-9+/]{50,}={0,2}$/.test(body)) return null;
        const senderName = event.sender?.name || event.getSender?.() || tRaw('push.unknownSender');
        return { senderName, body: this.formatBody(content) };
      };

      const onTimeline = (event: any, room: any) => {
        if (resolved) return;
        if (room?.roomId !== roomId) return;
        const result = tryExtract(event);
        if (result) { cleanup(); resolve(result); }
      };

      const onDecrypted = (event: any) => {
        if (resolved) return;
        if (event.getRoomId?.() !== roomId) return;
        const result = tryExtract(event);
        if (result) { cleanup(); resolve(result); }
      };

      const timer = setTimeout(() => {
        if (resolved) return;
        cleanup();
        // Last attempt: check timeline once more
        resolve(current() ? this.findDecryptedEvent(roomId, eventId) : null);
      }, timeoutMs);

      client.on('Room.timeline', onTimeline);
      client.on('Event.decrypted', onDecrypted);
    });
  }

  /** Search room timeline for a specific decrypted event */
  private findDecryptedEvent(
    roomId: string,
    eventId: string | undefined,
  ): { senderName: string; body: string } | null {
    const room = this.matrixClient?.getRoom(roomId);
    if (!room) return null;
    const events = room.getLiveTimeline().getEvents();
    // Search backwards (newest first)
    for (let i = events.length - 1; i >= Math.max(0, events.length - 5); i--) {
      const ev = events[i];
      if (eventId && ev.getId?.() !== eventId) continue;
      if (ev.getType?.() !== 'm.room.message') continue;
      if (ev.isDecryptionFailure?.()) continue;
      const content = ev.getContent?.();
      const body = content?.body;
      if (!body || typeof body !== 'string') continue;
      if (/^[A-Za-z0-9+/]{50,}={0,2}$/.test(body)) continue;
      const senderName = ev.sender?.name || ev.getSender?.() || tRaw('push.unknownSender');
      return { senderName, body: this.formatBody(content) };
    }
    return null;
  }

  /** Format message body based on msgtype */
  private formatBody(content: any): string {
    const msgtype = content?.msgtype;
    const body = content?.body || tRaw('push.newMessage');
    switch (msgtype) {
      case 'm.image': return tRaw('push.photo');
      case 'm.video': return tRaw('push.video');
      case 'm.audio': return tRaw('push.voiceMessage');
      case 'm.file': return `${tRaw('push.file')} ${body}`;
      default: return body;
    }
  }

  /** Handle push data forwarded from native FortaFirebaseMessagingService */
  private handlePushFromNative(data: PushPayload): void {
    const roomId = data.room_id;
    if (!roomId) return;

    // handle push forwarded from native

    // Handle calls
    if (data.msg_type === 'm.call.invite') {
      // "Incoming calls" off: no ringer (#1388). Native drops these pushes
      // too; a build whose native copy lags still must not ring.
      if (!isIncomingCallsEnabled()) {
        interopLog('push', 'call push ignored: incoming calls off', { roomId });
        return;
      }
      // Prefer the stable Matrix call_id over event_id: caller clients
      // resend m.call.invite with a new event_id each retry while keeping
      // the call_id constant. Session 41.
      const callId = data.call_id || data.event_id || '';

      // WEE-35: drop a duplicate call push (FCM retry / multi-delivery) so we
      // don't fire the native ringer twice for one call. Push-private window —
      // does NOT dedup against the real /sync MatrixCall (see call-push-dedup).
      if (!shouldRingForCallPush(callId)) {
        interopLog('push', 'duplicate call push suppressed', { callId, roomId });
        return;
      }
      interopLog('push', 'call push → ring', { callId, roomId });

      this.onCallPush?.({
        callId,
        callerName: nameToShow(roomId, data.sender_display_name || tRaw('push.unknownSender')),
        roomId,
        hasVideo: false,
      });
      return;
    }

    // Any other call event — a hangup, a reject, another device's answer — is
    // signalling, not a chat message. Native has already taken the ringer
    // down; here it must not become "New message", an unread bump or a
    // notification. The invite family stays with the branch above.
    if (data.msg_type?.startsWith('m.call.') && !data.msg_type.startsWith('m.call.invite')) {
      return;
    }

    // Suppress notification if user is actively viewing this chat (app in foreground + room open)
    if (!document.hidden && !isAppLocked() && this.getActiveRoomId?.() === roomId) {
      PushData.cancelNotification({ roomId }).catch(() => {});
      return;
    }

    // Optimistic room preview update — make the room list reflect this push
    // IMMEDIATELY, before /sync completes. Fire-and-forget: errors are non-fatal.
    // The monotonic guard in optimisticUpdateFromPush ensures this never
    // overwrites newer data that EventWriter already wrote from /sync.
    if (this.optimisticRoomUpdate) {
      // Build a minimal content-like object for formatBody (it expects { msgtype, body })
      const preview = this.formatBody({
        msgtype: data.content_msgtype || 'm.text',
        body: tRaw('push.newMessage'),
      });
      const ts = Date.now(); // Server timestamp not available in push — use local time.
                             // EventWriter's updateLastMessage will overwrite with real ts.
      // Pass event_id so updateLastMessage can recognize "same event"
      // and replace this optimistic placeholder when /sync delivers the
      // real (decrypted) body — see room-repository.ts updateLastMessage.
      this.optimisticRoomUpdate(roomId, preview, ts, data.sender, data.event_id).catch(() => {});
    }

    // Try to decrypt and show rich notification
    if (data.event_id) {
      this.tryDecryptAndReplace(data);
    }
  }

  async init(matrixClient: any): Promise<void> {
    if (!isNative) return;

    this.releaseListeners();
    const session = this.listeners;
    if (this.matrixClient !== matrixClient) {
      this.fcmToken = null;
      this.voipToken = null;
    }
    this.matrixClient = matrixClient;
    const current = this.sessionGuard();
    try {
      await PushData.markSessionActive();
    } catch (e) {
      console.warn('[PushService] markSessionActive failed:', e);
    }
    if (!current()) return;
    void syncIncomingCallsSettingToNative();
    // init push service

    // 1. Request notification permission (Android 13+ shows OS dialog)
    const currentStatus = await PushNotifications.checkPermissions();
    if (!current()) return;
    if (currentStatus.receive !== 'granted') {
      const permission = await PushNotifications.requestPermissions();
      if (!current()) return;
      if (permission.receive !== 'granted') {
        console.warn('[PushService] Push permission not granted');
      }
    }


    // 3. Listen for push data forwarded from native service
    session.push(PushData.addListener('pushReceived', (data) => {
      if (current()) this.handlePushFromNative(data as PushPayload);
    }));

    // Listen for notification tap (Android source: PushDataPlugin emits
    // pushOpenRoom directly; on iOS the native PushData plugin no longer
    // emits this — see iOS handler below).
    session.push(PushData.addListener('pushOpenRoom', (data) => {
      if (!current()) return;
      // push tap → open room
      window.dispatchEvent(new CustomEvent('push:openRoom', {
        detail: { roomId: data.roomId, eventId: data.eventId },
      }));
    }));
    await Promise.all(session);
    if (!current()) return;

    // Check for buffered push intent from cold-start (native fired before JS was ready)
    try {
      const pending = await PushData.getPendingIntent();
      if (!current()) return;
      if (pending.roomId) {
        console.log('[PushService] Found pending push intent from cold start:', pending.roomId);
        window.dispatchEvent(new CustomEvent('push:openRoom', {
          detail: { roomId: pending.roomId, eventId: pending.eventId, isFromStart: true },
        }));
      }
    } catch (e) {
      console.warn('[PushService] Failed to check pending intent:', e);
    }

    // 4. Register for FCM (skip when google-services.json was not bundled — crashes otherwise).
    // The probe is an Android plugin method: on iOS `PushData` is
    // IOSPushIntentPlugin, which has no `isFcmAvailable`, so the call rejects
    // with UNIMPLEMENTED and every iOS build used to bail out here — no APNs
    // registration and no VoIP pusher, ever (iPhone XR, 2026-09-24). Firebase
    // on iOS is configured from GoogleService-Info.plist and aborts at launch
    // when it is missing, so an iOS build that got this far has it.
    if (!current()) return;
    let fcmAvailable = true;
    if (!isIOS) {
      try {
        const status = await PushData.isFcmAvailable();
        fcmAvailable = status.available;
      } catch (e) {
        console.warn('[PushService] isFcmAvailable check failed, assuming FCM disabled:', e);
        fcmAvailable = false;
      }
    }

    if (!current()) return;
    if (!fcmAvailable) {
      console.warn(
        '[PushService] FCM not configured (no google-services.json at build time) — skipping PushNotifications.register()',
      );
      return;
    }

    // iOS foreground/background taps come from Capacitor's notification delegate.
    if (isIOS) {
      session.push(PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        if (!current()) return;
        const data = (action.notification.data ?? {}) as Record<string, unknown>;
        const roomId = typeof data.room_id === 'string' ? data.room_id : undefined;
        if (!roomId) return;
        const eventId = typeof data.event_id === 'string' ? data.event_id : undefined;
        window.dispatchEvent(new CustomEvent('push:openRoom', {
          detail: { roomId, eventId },
        }));
      }));
    }

    session.push(PushNotifications.addListener('registration', async ({ value: token }) => {
      if (!current()) return;
      await this.registerPusher(matrixClient, token);
      const activeToken = () => current() && this.fcmToken === token;
      if (!activeToken()) return;
      await this.ensureCallHangupPushRule(matrixClient);
      if (!activeToken()) return;
      await this.ensureCallSelectAnswerPushRule(matrixClient);
      if (!activeToken()) return;
      await this.syncRoomNamesToNative();
      if (activeToken()) await this.syncSenderNamesToNative();
    }));

    session.push(PushNotifications.addListener('registrationError', (error) => {
      if (current()) console.error('[PushService] Registration error:', error);
    }));
    await Promise.all(session);
    await this.tokenReset;
    if (!current()) return;
    await PushNotifications.register();
    if (!current()) return;

    // 5. iOS-only: register a SECOND pusher for VoIP (PushKit). The
    // Swift IOSVoIPPushPlugin starts the PKPushRegistry in load(), so
    // by the time we get here iOS may already have handed us a token —
    // grab it eagerly. Subsequent rotations come through the
    // voipTokenReceived listener.
    if (isIOS) {
      try {
        let receivedToken = false;
        session.push(IOSVoIPPush.addListener('voipTokenReceived', async ({ token, environment }) => {
          if (!current()) return;
          receivedToken = true;
          await this.registerVoipPusher(matrixClient, token, environment);
        }));
        session.push(IOSVoIPPush.addListener('voipTokenInvalidated', async () => {
          if (!current()) return;
          receivedToken = true;
          const previous = this.voipToken;
          this.voipToken = null;
          if (previous) await this.takeBackLatePusher(matrixClient, buildVoipPusherPayload(previous, this.voipEnvironment));
        }));
        await Promise.all(session);
        if (!current() || receivedToken) return;
        const { token, environment } = await IOSVoIPPush.getToken();
        if (current() && !receivedToken && token) {
          await this.registerVoipPusher(matrixClient, token, environment);
        }
      } catch (e) {
        console.warn('[PushService] IOSVoIPPush wiring failed:', e);
      }
    }
  }

  private async markLoggedOut(): Promise<void> {
    try {
      await PushData.markLoggedOut();
    } catch (e) {
      console.warn('[PushService] markLoggedOut failed:', e);
    }
  }

  /**
   * The app started with nobody signed in. An install that signed out before
   * logout removed pushers still has them on the homeserver, and kept ringing
   * for that account (Pixel, TEST3, 2026-09-24): tell native to drop pushes
   * (iOS: report and end VoIP calls at once) and, on Android, delete the FCM
   * token, so those pushers die at FCM and a later login gets a token no old
   * pusher knows. Never throws.
   */
  settleSignedOutLaunch(): void {
    if (!isNative || this.matrixClient) return;
    void this.markLoggedOut();
    if (isIOS) return;
    this.tokenReset = Promise.resolve()
      .then(() => PushNotifications.unregister())
      .catch((e) => console.warn('[PushService] FCM token delete failed:', e));
  }

  /**
   * Stop this device's pushes for the account that is logging out. Must run
   * while the Matrix client still holds its access token.
   *
   * Logout used to leave the pusher on the homeserver, and the Pixel kept
   * ringing for the account it had signed out of (TEST3, 2026-09-24). Three
   * layers, the local one first because it needs no network:
   *  1. Native is told the account is gone: Android's FCM service drops every
   *     push (PushSessionPolicy); iOS reports a VoIP push and ends it at once.
   *  2. The homeserver deletes this device's pushers (`kind: null`).
   *  3. Android: the FCM token is deleted, so a pusher that step 2 missed —
   *     offline, or left by an older build — dies at FCM on its next send.
   * Waits at most LOGOUT_UNREGISTER_TIMEOUT_MS; never throws.
   */
  async unregisterForLogout(): Promise<void> {
    if (!isNative) return;
    const matrixClient = this.matrixClient;
    const fcmToken = this.fcmToken;
    const voipToken = this.voipToken;
    const voipEnvironment = this.voipEnvironment;
    this.matrixClient = null;
    this.fcmToken = null;
    this.voipToken = null;

    this.releaseListeners();
    const removals: Promise<unknown>[] = [this.markLoggedOut()];
    if (matrixClient && fcmToken) {
      const payload = buildPusherPayload(fcmToken, { isIOS });
      removals.push(this.takeBackLatePusher(matrixClient, payload));
    }
    if (matrixClient && voipToken) {
      const payload = buildVoipPusherPayload(voipToken, voipEnvironment);
      removals.push(this.takeBackLatePusher(matrixClient, payload));
    }
    if (!isIOS) {
      this.tokenReset = Promise.resolve().then(() => PushNotifications.unregister()).catch(() => undefined);
      removals.push(this.tokenReset);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), LOGOUT_UNREGISTER_TIMEOUT_MS);
    });
    const outcome = await Promise.race([Promise.allSettled(removals), timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      console.warn('[PushService] Pusher removal did not finish before logout went on');
      return;
    }
    for (const r of outcome) {
      if (r.status === 'rejected') console.warn('[PushService] Pusher removal failed:', r.reason);
    }
  }
}

// Extend String prototype locally for hashCode
declare global {
  interface String {
    hashCode(): number;
  }
}

String.prototype.hashCode = function(): number {
  let hash = 0;
  for (let i = 0; i < this.length; i++) {
    hash = ((hash << 5) - hash + this.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
};

export const pushService = new PushService();
