import type { UserData } from "./types";

import { PocketnetInstanceConfigurator } from "../chat-scripts";
import { PocketnetInstance } from "../chat-scripts/config/pocketnetinstance";
import { withTimeout } from "@/shared/lib/with-timeout";
import { flattenPeertubeServers } from "@/shared/lib/peertube/remove-peertube-account";
import {
  hasFreshArchivedPeertubeServers,
  loadArchivedPeertubeServers,
  setArchivedPeertubeServers,
} from "@/shared/lib/image-url";
import { PROXY_NODES } from "@/shared/config/constants";
import { toBastyonCollectionData, type BastyonCollectionData } from "@/shared/lib/bastyon-collection";
import {
  ensureActionBroadcast,
  type BroadcastableAction,
} from "@/entities/auth/lib/ensure-action-broadcast";
import {
  configurePocketnetNodes,
  callPocketnetRpc,
  unwrapRpcPayload,
  buildNodeBaseUrls,
  setPocketnetRpcRouter,
  setNodeFailoverStickyIndex,
  installSdkRpcBridge,
} from "@/shared/lib/pocketnet";
import { useProxyStore } from "@/entities/proxy";
import { primePeerTubeSources } from "@/shared/lib/video-embed";

/** One page of `getprofilefeed`: posts, plus the profiles the page mentions. */
export interface ProfileFeedPage {
  contents: unknown[];
  /** Raw `getuserprofile` rows (post authors, last commenters) — rpc-ex only. */
  users: Record<string, unknown>[];
}

export type EditUserDataResult =
  | { success: true; action: unknown }
  | { success: false; reason: "timeout" | "rejected" | "network"; error: string };

export interface BastyonPostData {
  txid: string;
  address: string;
  caption: string;
  message: string;
  images: string[];
  url: string;
  tags: string[];
  settings: { v?: string };
  time: number;
  scoreSum?: number;
  scoreCnt?: number;
  myVal?: number;
  repost?: BastyonPostData;
  /** A repost marker was present in the RPC payload but no original txid
   *  could be extracted — UI should show a fallback link, not a bare card. */
  repostUnresolved?: boolean;
}

const HEX64_RE = /^[a-f0-9]{64}$/;

/** Pocketnet encodes the reblogged txid as `repost.v` (golden reference:
 *  pocketnet `_map.js` → `txidRepost: self.repost.v`), or ships a bare txid
 *  string; there is no `repost.txid` in the node schema (WEE-101).
 *  Returns the matched source alongside the txid so callers read the repost's
 *  content fields from the same payload the txid came from — never from an
 *  unrelated object earlier in the candidate list. */
export function extractRepostTxid(...sources: unknown[]): { txid: string; source: unknown } | null {
  for (const source of sources) {
    const candidate =
      typeof source === "string"
        ? source
        : source && typeof source === "object"
          ? ((source as Record<string, unknown>).v ?? (source as Record<string, unknown>).txid)
          : undefined;
    if (typeof candidate === "string" && HEX64_RE.test(candidate.toLowerCase())) {
      return { txid: candidate.toLowerCase(), source };
    }
  }
  return null;
}

function hasPostContent(post: BastyonPostData): boolean {
  return !!(post.caption || post.message || post.images.length || post.url);
}

/** True when a value looks like a repost marker (object or non-empty string).
 *  Numbers are excluded on purpose — feed fields like `r` can be ratings. */
function isRepostMarker(value: unknown): boolean {
  return (typeof value === "object" && value !== null) || (typeof value === "string" && value !== "");
}

/** A psdk pShare (already decoded + XSS-cleaned by sdk.js) as Forta's post
 *  data. A repost carries only the original's txid — the nested PostCard loads
 *  the original itself (through psdk too). */
export function shareToPostData(share: PShareSDK): BastyonPostData {
  const time = share.time instanceof Date ? Math.floor(share.time.getTime() / 1000) : Number(share.time) || 0;
  const post: BastyonPostData = {
    txid: share.txid,
    address: share.address ?? "",
    caption: share.caption ?? "",
    // Articles v2: sdk.js parses the Editor.js JSON; Forta renders it from a string.
    message: typeof share.message === "string" ? share.message : JSON.stringify(share.message ?? ""),
    images: Array.isArray(share.images) ? share.images : [],
    url: share.url ?? "",
    tags: Array.isArray(share.tags) ? share.tags : [],
    settings: (share.settings as { v?: string }) ?? {},
    time,
    scoreSum: Number(share.score ?? 0),
    scoreCnt: Number(share.scnt ?? 0),
    myVal: share.myVal != null ? Number(share.myVal) : undefined,
  };
  const extracted = extractRepostTxid(share.repost);
  if (extracted) {
    post.repost = {
      txid: extracted.txid, address: "", caption: "", message: "", images: [], url: "", tags: [], settings: {}, time: 0,
    };
  } else if (isRepostMarker(share.repost)) {
    post.repostUnresolved = true;
  }
  return post;
}

export interface PostComment {
  id: string;
  postid: string;
  parentid: string;
  answerid: string;
  address: string;
  message: string;
  time: number;
  scoreUp: number;
  scoreDown: number;
  myScore?: number;
  /** Image URLs attached to the comment. */
  images?: string[];
  /** The comment was deleted by its author (body is empty). */
  deleted?: boolean;
}

function tryDecodeUri(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** Comment body: `msg` is a JSON string {"message","url","images","info"}
 *  with URI-encoded fields (Bastyon's psdk.comment.cleanData trydecodes
 *  them), sometimes URL-encoded plain text. */
function parseCommentMsg(raw: string): { message: string; images: string[] } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { message?: unknown; images?: unknown };
      if (typeof parsed.message === "string") {
        const images = Array.isArray(parsed.images)
          ? parsed.images.filter((i): i is string => typeof i === "string" && !!i).map(tryDecodeUri)
          : [];
        return { message: tryDecodeUri(parsed.message), images };
      }
    } catch { /* not JSON, fall through */ }
  }
  return { message: tryDecodeUri(raw), images: [] };
}

/** Normalize a getcomments RPC response (flat array or {data|result: []}). */
export function parseCommentsResponse(data: unknown, fallbackPostId: string): PostComment[] {
  if (!data) return [];
  const wrapped = data as { data?: unknown; result?: unknown };
  const items = Array.isArray(data) ? data : wrapped.data ?? wrapped.result ?? [];
  if (!Array.isArray(items)) return [];
  return items
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => {
      const body = typeof c.msg === "string"
        ? parseCommentMsg(c.msg)
        : { message: typeof c.message === "string" ? c.message : "", images: [] };
      return {
        id: String(c.id ?? c.txid ?? ""),
        postid: String(c.postid ?? fallbackPostId),
        parentid: String(c.parentid ?? ""),
        answerid: String(c.answerid ?? ""),
        address: String(c.address ?? ""),
        message: body.message,
        images: body.images,
        time: Number(c.time ?? 0),
        scoreUp: Number(c.scoreUp ?? 0),
        scoreDown: Number(c.scoreDown ?? 0),
        myScore: c.myScore != null ? Number(c.myScore) : undefined,
        deleted: c.deleted === true || c.deleted === 1 || undefined,
      };
    });
}

type OnLoadUserData = (userData: UserData) => void;

/** Per-RPC ceiling for the blockchain-registration (step 2) proxy calls.
 *  These hit a single pinned Pocketnet proxy (`N.pocketnet.app:8899`); when that
 *  node is blocked/unreachable (RU ISP filtering — same root cause as WEE-13)
 *  the SDK fetch never settles and the registration UI "spins on step 2"
 *  indefinitely. A 15s bound converts that hang into a surfaced error so the
 *  caller can rotate to another proxy / show retry UX (WEE-23). */
const REGISTRATION_RPC_TIMEOUT = 15_000;
/** Bound for each network step of account deletion (unspents, server list, accDel). */
const ACCOUNT_DELETE_TIMEOUT = 30_000;
/** Bound for each step of the archived peertube hosts load (ping, SDK call). */
const PEERTUBE_SERVERS_TIMEOUT = 10_000;

/** Window for coalescing per-post getpagescores requests into one batched call. */
const SCORE_BATCH_WINDOW_MS = 50;

export class AppInitializer {
  private actions: InstanceType<typeof Actions> | null = null;
  private api: InstanceType<typeof Api> | null = null;
  private psdk: InstanceType<typeof pSDK> | null = null;
  private pocketnetInstance: PocketnetInstanceType | null = null;
  private _available = false;
  private postCache = new Map<string, BastyonPostData>();
  private collectionCache = new Map<string, BastyonCollectionData>();

  // Coalesce per-post getpagescores requests into a single psdk.myScore.load
  // call (the SDK batches + caches, but only when all txids share one call).
  private pendingScores = new Map<string, Array<(v: number | null) => void>>();
  private scoreFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private scoreFlushUpdate = false;

  /** Coalesce concurrent getBlockHeight callers + cool down after a failed /
   *  zero-height result so outages don't stampede node-failover RPCs. */
  private blockHeightInFlight: Promise<number> | null = null;
  private blockHeightCooldownUntil = 0;
  private blockHeightLastResult = 0;
  private static readonly BLOCK_HEIGHT_COOLDOWN_MS = 45_000;

  /** One getnodeinfo serves both the node-time sync and the block height at
   *  boot: concurrent callers share the request, later ones reuse the answer
   *  for NODE_INFO_REUSE_MS (blocks are ~1 min apart). */
  private nodeInfoInFlight: Promise<{ info: unknown; fetchedAt: number }> | null = null;
  private nodeInfoLast: { info: unknown; fetchedAt: number } | null = null;
  private static readonly NODE_INFO_REUSE_MS = 30_000;

  /** Proxy ping (initApi + waitForApiReady) shared by every boot RPC, so the
   *  blockchain calls all start together once a proxy answered. */
  private apiReadyPromise: Promise<boolean> | null = null;
  private peertubeServersPromise: Promise<void> | null = null;

  /** UserInfo broadcast action currently queued per address, keyed by
   *  address. The Actions SDK manages a queued action's retries itself (a 3s
   *  internal interval started by `Actions.init()`) — calling
   *  `addActionAndSendIfCan` again for the same account creates a SECOND
   *  queued action instead of advancing the first. The SDK's own collision
   *  guard only supersedes an older UserInfo action while it hasn't been
   *  sent yet; once sent, both coexist and the SDK rejects one of them with
   *  "actions_collision" the next time it processes the queue. Reuse the
   *  same action reference across registration poll retries instead of
   *  requeuing a fresh one on every attempt. */
  private pendingUserInfoActions = new Map<string, BroadcastableAction>();

  constructor(pocketnetInstance: PocketnetInstanceType) {
    this.pocketnetInstance = pocketnetInstance;

    // Configure the shared RPC node pool (1/2/4.pocketnet.app:8899) for the
    // centralized failover client — done before the standalone guard so direct
    // fetches have failover even when the SDK globals are absent.
    const listofproxies = pocketnetInstance.options.listofproxies;
    configurePocketnetNodes(buildNodeBaseUrls(listofproxies));

    // Sync Networking proxy switcher + route callPocketnetRpc through it.
    try {
      const proxyStore = useProxyStore();
      if (listofproxies?.length) {
        proxyStore.setGateways(listofproxies);
      }
      setPocketnetRpcRouter({
        shouldUseLocal: () => proxyStore.shouldUseLocal(),
        allowLocalFallback: () => proxyStore.allowLocalFallback(),
        gatewayBaseUrls: () => proxyStore.gatewayBaseUrls(),
      });
      const urls = proxyStore.gatewayBaseUrls();
      configurePocketnetNodes(urls);
      const pin = proxyStore.pinnedGatewayId;
      if (pin) {
        const idx = urls.findIndex((u) => u.includes(pin));
        if (idx >= 0) setNodeFailoverStickyIndex(idx);
      }
    } catch (e) {
      console.warn("[AppInitializer] proxy store wire skipped:", e);
    }

    // Api / Actions / pSDK are globals injected by Bastyon platform scripts.
    // In standalone (Electron) mode they don't exist — run in degraded mode.
    if (typeof Api === "undefined" || typeof Actions === "undefined" || typeof pSDK === "undefined") {
      console.warn("[AppInitializer] Platform globals not available — running in standalone mode");
      return;
    }
    // Route Api.rpc → callPocketnetRpc (Local / gateway sticky). Ping/fetch stay on remotes.
    this.api = new Api(pocketnetInstance);
    installSdkRpcBridge(this.api);

    console.log('pocketnetInstance', pocketnetInstance)

    this.actions = new Actions(pocketnetInstance, this.api);
    this.actions.init();
    this.psdk = new pSDK({
      actions: this.actions,
      api: this.api,
      app: pocketnetInstance
    });
    this._available = true;
  }

  syncNodeTime() {
    if (!this.api || !this.actions) return Promise.resolve();
    return this.fetchNodeInfo().then(({ info, fetchedAt }) => {
      // Measured against when the answer arrived, so a reused answer is exact.
      const timeDifference =
        (info as { time: number }).time - Math.floor(fetchedAt / 1000);
      PocketnetInstanceConfigurator.setTimeDifference(timeDifference);
      this.actions!.prepare();
    });
  }

  /** getnodeinfo through the SDK Api, deduplicated (see nodeInfoInFlight). */
  private fetchNodeInfo(): Promise<{ info: unknown; fetchedAt: number }> {
    const last = this.nodeInfoLast;
    if (last && Date.now() - last.fetchedAt < AppInitializer.NODE_INFO_REUSE_MS) {
      return Promise.resolve(last);
    }
    if (this.nodeInfoInFlight) return this.nodeInfoInFlight;
    const api = this.api;
    if (!api) return Promise.reject(new Error("Api not available"));
    // After the proxy ping, so the block-height poll Matrix starts early joins
    // the node-time request instead of racing it.
    this.nodeInfoInFlight = this.whenApiReady()
      .catch(() => false)
      .then(() => api.rpc("getnodeinfo"))
      .then((info: unknown) => {
        const result = { info, fetchedAt: Date.now() };
        if (AppInitializer.nodeInfoHeight(info) > 0) this.nodeInfoLast = result;
        return result;
      })
      .finally(() => {
        this.nodeInfoInFlight = null;
      });
    return this.nodeInfoInFlight;
  }

  /** Resolves once a Bastyon proxy answered the ping (false when none did, or
   *  in standalone mode). A failed result is not kept, so the next call pings again. */
  whenApiReady(): Promise<boolean> {
    if (!this._available || !this.api) return Promise.resolve(false);
    if (!this.apiReadyPromise) {
      const ready = this.initApi()
        .then(() => this.waitForApiReady())
        .then(
          (ok) => {
            if (!ok && this.apiReadyPromise === ready) this.apiReadyPromise = null;
            return ok;
          },
          (e: unknown) => {
            if (this.apiReadyPromise === ready) this.apiReadyPromise = null;
            throw e;
          },
        );
      this.apiReadyPromise = ready;
    }
    return this.apiReadyPromise;
  }

  /** Archived peertube hosts (image URL rewriting). Asked from the proxy that
   *  answered the ping; without the Bastyon Api, or when that path fails or
   *  stalls, straight from the first proxy. Every step is bounded: a hung ping
   *  or SDK call used to leave the cached promise pending forever, so avatars
   *  on archived hosts never got rewritten and no retry ever ran. A stored list
   *  younger than the TTL skips the request; on failure the stored list stays. */
  loadArchivedPeertubeServers(): Promise<void> {
    if (this.peertubeServersPromise) return this.peertubeServersPromise;
    if (hasFreshArchivedPeertubeServers()) return Promise.resolve();
    const load: Promise<void> = (async (): Promise<boolean> => {
      let viaApi: string[] | null | undefined = null;
      try {
        const ready = await withTimeout(this.whenApiReady(), PEERTUBE_SERVERS_TIMEOUT, "proxy ping");
        // The list lives on the pinged proxy, not on Api itself (as in pocketnet).
        const proxy = ready && this.api ? this.api.get.current() : undefined;
        if (proxy) {
          viaApi = await withTimeout(proxy.api.peertubeserversList(), PEERTUBE_SERVERS_TIMEOUT, "peertubeserversList");
        }
      } catch (e) {
        console.warn("[appInit] peertubeserversList via Api failed, asking the proxy directly:", e);
      }
      if (Array.isArray(viaApi) && viaApi.length > 0) {
        setArchivedPeertubeServers(viaApi);
        console.info(`[appInit] Loaded ${viaApi.length} archived peertube servers`);
        return true;
      }
      const servers = await loadArchivedPeertubeServers(`https://${PROXY_NODES[0].host}:${PROXY_NODES[0].port}`);
      return servers.length > 0;
    })().then((loaded) => {
      // Nothing loaded: let the next fetchUserInfo retry ask again.
      if (!loaded && this.peertubeServersPromise === load) this.peertubeServersPromise = null;
    });
    this.peertubeServersPromise = load;
    return load;
  }

  /** Fetch current blockchain block height via getnodeinfo RPC.
   *  Block height is the linchpin for Pcrypto key derivation, so a single
   *  502 node must not zero it out: try the SDK path first, then fall back to a
   *  direct getnodeinfo fetch that fails over across all configured nodes.
   *
   *  Concurrent callers share one in-flight promise. After a zero/failed
   *  result we cool down (~45s) and return the last known height so a DNS
   *  outage does not stampede every proxy node on each 60s poll + WS reconnect. */
  async getBlockHeight(): Promise<number> {
    if (this.blockHeightInFlight) return this.blockHeightInFlight;

    if (Date.now() < this.blockHeightCooldownUntil) {
      return this.blockHeightLastResult;
    }

    this.blockHeightInFlight = this.fetchBlockHeightUncached().finally(() => {
      this.blockHeightInFlight = null;
    });
    return this.blockHeightInFlight;
  }

  /** getnodeinfo reports the tip as `lastblock.height` (what pocketnet reads);
   *  a bare `height` is accepted too. */
  private static nodeInfoHeight(info: unknown): number {
    const i = (info ?? {}) as { height?: unknown; lastblock?: { height?: unknown } };
    const height = Number(i.lastblock?.height ?? i.height);
    return Number.isFinite(height) && height > 0 ? height : 0;
  }

  private async fetchBlockHeightUncached(): Promise<number> {
    let height = 0;

    // Primary: SDK Api (has its own internal node handling).
    if (this.api) {
      try {
        const { info } = await this.fetchNodeInfo();
        height = AppInitializer.nodeInfoHeight(info);
        if (height > 0) {
          this.blockHeightLastResult = height;
          this.blockHeightCooldownUntil = 0;
          return height;
        }
        console.warn("[appInit] getBlockHeight via SDK returned 0 — falling back to direct node failover");
      } catch (e) {
        console.warn("[appInit] getBlockHeight via SDK failed — falling back to direct node failover:", e);
      }
    }

    // Fallback: direct getnodeinfo with cross-node failover. Recovers block
    // height (and therefore encryption) when the SDK's node is 502 and it does
    // not rotate. Best-effort — returns 0 like before if every node is down.
    try {
      const envelope = await callPocketnetRpc<{ height?: number; lastblock?: { height?: number } }>({
        method: "getnodeinfo",
      });
      height = AppInitializer.nodeInfoHeight(unwrapRpcPayload(envelope));
    } catch (e) {
      console.error("[appInit] getBlockHeight error (all nodes failed):", e);
      height = 0;
    }

    if (height > 0) {
      this.blockHeightLastResult = height;
      this.blockHeightCooldownUntil = 0;
    } else {
      this.blockHeightCooldownUntil = Date.now() + AppInitializer.BLOCK_HEIGHT_COOLDOWN_MS;
    }
    return height;
  }

  /** Find a proxy node that has a registration wallet.
   *  Ensures the API is initialized and ready before querying. */
  async getRegistrationProxy(): Promise<{ id: string } | null> {
    if (!this.api) return null;
    try {
      await this.initApi();
      await this.waitForApiReady();
      // Use proxywithwallet() instead of proxywithwalletls() to avoid
      // globalpreloader() which depends on jQuery ($) not available in chat app.
      // 15s bound so a blocked proxy can't hang the "preparing account" step —
      // the caller's ProxyRotator then retries / surfaces an error (WEE-23).
      const proxy = await withTimeout(
        this.api.get.proxywithwallet(),
        REGISTRATION_RPC_TIMEOUT,
        "proxywithwallet",
      );
      return proxy ? { id: proxy.id ?? proxy } : null;
    } catch (e) {
      console.error("[appInit] getRegistrationProxy error:", e);
      return null;
    }
  }

  /** Fetch a captcha image from the proxy node.
   *  Response shape: { id, img (SVG string), done } — possibly wrapped in `data`. */
  async getCaptcha(proxyId: string, currentCaptchaId?: string) {
    if (!this.api) return null;
    try {
      const payload: Record<string, unknown> = { captcha: currentCaptchaId || null };
      const raw = await withTimeout(
        this.api.fetchauth("captcha", payload, { proxy: proxyId }),
        REGISTRATION_RPC_TIMEOUT,
        "getCaptcha",
      );
      // fetchauth may return { data: { id, img, done } } or { id, img, done } directly
      const result = raw?.data ?? raw;
      return result;
    } catch (e) {
      console.error("[appInit] getCaptcha error:", e);
      return null;
    }
  }

  /** Submit captcha solution to the proxy node.
   *  Response shape: { id, done: true } on success. */
  async solveCaptcha(proxyId: string, captchaId: string, text: string) {
    if (!this.api) return null;
    try {
      const raw = await withTimeout(
        this.api.fetchauth(
          "makecaptcha",
          { captcha: captchaId, text, angles: null },
          { proxy: proxyId }
        ),
        REGISTRATION_RPC_TIMEOUT,
        "solveCaptcha",
      );
      const result = raw?.data ?? raw;
      return result;
    } catch (e) {
      console.error("[appInit] solveCaptcha error:", e);
      return null;
    }
  }

  /** Request free registration PKOIN from the proxy node.
   *  Uses the same endpoint as Bastyon: free/balance with key='registration'. */
  async requestFreeRegistration(address: string, captchaId: string, proxyId: string) {
    if (!this.api) return null;
    try {
      const raw = await withTimeout(
        this.api.fetchauth(
          "free/balance",
          { address, captcha: captchaId, key: "registration" },
          { proxy: proxyId }
        ),
        REGISTRATION_RPC_TIMEOUT,
        "requestFreeRegistration",
      );
      const result = raw?.data ?? raw;
      return result;
    } catch (e) {
      console.error("[appInit] requestFreeRegistration error:", e);
      throw e;
    }
  }

  /** Broadcast a UserInfo transaction for a newly registered account.
   *  Includes encryption public keys so other users can encrypt messages for this account.
   *  Returns { action, registrationNode } where registrationNode is the node that processed
   *  the sendrawtransaction — use it as fnode for subsequent getuserstate calls.
   *
   *  New accounts: `addActionAndSendIfCan` only queues (checkAccountReadySend requires
   *  already-registered status). We preload unspents, force `processingWithIteractions`
   *  (vendor spelling — see ensure-action-broadcast.ts), and require a real txid —
   *  otherwise registration UI hangs on step 2 forever. */
  async registerUserProfile(
    address: string,
    profile: { name: string; language: string; about: string },
    encryptionPublicKeys?: string[],
    image?: string
  ): Promise<{ action: unknown; registrationNode: string | null }> {
    if (!this.actions) return { action: null, registrationNode: null };
    const userInfo = new UserInfo();
    userInfo.name.set(superXSS(profile.name));
    userInfo.language.set(superXSS(profile.language));
    userInfo.about.set(superXSS(profile.about));
    userInfo.image.set(superXSS(image || ""));
    userInfo.site.set("");
    userInfo.addresses.set([]);
    userInfo.ref.set(null);
    userInfo.keys.set(encryptionPublicKeys ?? null);

    // 45s ceiling: queue + force-send + proxy round-trip. Without this the
    // registration stepper can spin on step 2 indefinitely (same class of bug
    // as editUserData before its 30s timeout).
    const action = await withTimeout(
      this.broadcastUserInfoAction(address, userInfo),
      45_000,
      "registerUserProfile",
    );

    const registrationNode = this.extractNodeFromAction(action);
    console.log("[appInit] registerUserProfile: registrationNode =", registrationNode);
    return { action, registrationNode };
  }

  /** Queue UserInfo, warm unspent cache, force broadcast for new accounts.
   *
   *  Reuses an already-queued action for this address instead of requeuing:
   *  a fresh `UserInfo` object is passed in on every registration poll
   *  retry, but the vendor `Action` object returned by `addActionAndSendIfCan`
   *  already IS the thing to keep driving forward — the SDK tracks retries by
   *  action identity, not by re-diffing content. Queueing a second action
   *  while the first is still outstanding is exactly what produces
   *  "actions_collision" (see pendingUserInfoActions doc comment). */
  private async broadcastUserInfoAction(
    address: string,
    userInfo: InstanceType<typeof UserInfo>,
  ): Promise<BroadcastableAction> {
    const existing = this.pendingUserInfoActions.get(address);
    if (existing) {
      try {
        const result = await ensureActionBroadcast(existing);
        this.pendingUserInfoActions.delete(address);
        return result;
      } catch (e) {
        if (!existing.rejected) {
          // Not a terminal outcome — the SDK's own interval (or our own
          // timeout racing it) may still land this action. Keep monitoring
          // the SAME reference on the next retry instead of requeuing.
          throw e;
        }
        // Terminal rejection (e.g. code 18 username taken) — drop it so the
        // next attempt (fresh name via retryRegistrationWithNewName, or a
        // genuinely new UserInfo) queues a clean action.
        this.pendingUserInfoActions.delete(address);
        throw e;
      }
    }

    // Warm Actions unspent cache so makeTransaction does not hit
    // actions_noinputs → requestUnspents → platform.ui.captcha (absent in chat).
    try {
      const account = (
        this.actions as unknown as {
          addAccount(addr: string): { loadUnspents?: () => Promise<unknown> };
        }
      ).addAccount(address);
      if (typeof account?.loadUnspents === "function") {
        await withTimeout(
          account.loadUnspents(),
          REGISTRATION_RPC_TIMEOUT,
          "loadUnspents",
        );
      }
    } catch (e) {
      console.warn("[appInit] preload unspents before UserInfo broadcast failed:", e);
    }

    const queued = (await this.actions!.addActionAndSendIfCan(
      userInfo,
      null,
      address,
    )) as BroadcastableAction;
    this.pendingUserInfoActions.set(address, queued);

    try {
      const result = await ensureActionBroadcast(queued);
      this.pendingUserInfoActions.delete(address);
      return result;
    } catch (e) {
      if (!queued.rejected) throw e;
      this.pendingUserInfoActions.delete(address);
      throw e;
    }
  }

  /** Drop any queued-but-unresolved UserInfo action for an address so the
   *  next broadcastUserInfoAction call starts clean. Call on registration
   *  cancel/abort — otherwise a stale action reference could be reused if
   *  the same address is ever registered again in this app session. */
  clearPendingUserInfoAction(address: string): void {
    this.pendingUserInfoActions.delete(address);
  }

  /** Extract the node address from a completed action's transaction via global txidnodestorage.
   *  txidnodestorage is populated by api.js after every sendrawtransaction. */
  private extractNodeFromAction(action: unknown): string | null {
    try {
      const txid = (action as Record<string, unknown>)?.transaction as string | undefined;
      if (!txid) return null;
      const storage = (window as unknown as Record<string, unknown>).txidnodestorage as Record<string, string> | undefined;
      return storage?.[txid] ?? null;
    } catch {
      return null;
    }
  }

  async editUserData({
    address,
    userData
  }: {
    address: string;
    userData: UserData;
  }): Promise<EditUserDataResult> {
    if (!this.actions) {
      return { success: false, reason: "network", error: "Actions not available" };
    }
    const userInfo = new UserInfo();
    userInfo.name.set(superXSS(userData.name));
    userInfo.language.set(superXSS(userData.language));
    userInfo.about.set(superXSS(userData.about));
    userInfo.site.set(superXSS(userData.site));
    userInfo.image.set(superXSS(userData.image));
    userInfo.addresses.set(userData.addresses);
    userInfo.ref.set(userData.ref);
    userInfo.keys.set(userData.keys);

    try {
      // 30s timeout: UserInfo broadcast may queue on proxy; without a timeout
      // the UI silently hangs ("Save Changes" stuck on "Saving..." forever).
      const action = await withTimeout(
        this.actions.addActionAndSendIfCan(userInfo, null, address),
        30_000,
        "editUserData",
      );
      return { success: true, action };
    } catch (e: unknown) {
      const errMessage = e instanceof Error ? e.message : String(e);
      let reason: "timeout" | "rejected" | "network" = "network";
      if (errMessage.includes("timed out")) reason = "timeout";
      else if (/rejected|invalid|code\s*1\d/i.test(errMessage)) reason = "rejected";
      console.error("[appInit] editUserData failed:", errMessage);
      return { success: false, reason, error: errMessage };
    }
  }

  /** Spendable PKOIN of the signed-in account after refreshing its unspents
   *  (Pocketnet deleteaccount `prepare`). Null when the wallet is unavailable. */
  async getActualBalance(): Promise<number | null> {
    const account = this.actions?.getCurrentAccount?.();
    if (!account) return null;
    await withTimeout(account.updateUnspents(), ACCOUNT_DELETE_TIMEOUT, "updateUnspents");
    return account.actualBalance().actual;
  }

  /** Video servers of every peertube group (`peertube/allservers`), deduplicated. */
  async getPeertubeServers(): Promise<string[]> {
    if (!this.api) return [];
    await this.initApi();
    const data = await withTimeout(this.api.fetch("peertube/allservers"), ACCOUNT_DELETE_TIMEOUT, "peertube/allservers");
    return flattenPeertubeServers(data);
  }

  /** Broadcast Pocketnet's `accDel` transaction for `address`. Throws on failure. */
  async deleteAccountOnChain(address: string): Promise<unknown> {
    if (!this.actions) throw new Error("Actions not available");
    return withTimeout(
      this.actions.addActionAndSendIfCan(new DeleteAccount(), null, address),
      ACCOUNT_DELETE_TIMEOUT,
      "deleteAccount",
    );
  }

  initApi() {
    if (!this.api) return Promise.resolve();
    return this.api.initIf();
  }

  /** Expose the underlying loaded SDK Api instance.
   *  Used by ancillary services that need to issue arbitrary RPC calls or
   *  reuse the proxy URL discovery (`api.get.currentwss()`) without
   *  instantiating a second `Api` (which would double the proxy probing
   *  on startup). Returns `null` in standalone mode (Electron without
   *  Bastyon platform globals). */
  getRawApi(): InstanceType<typeof Api> | null {
    return this.api;
  }

  initializeAndFetchUserData(
    address: string,
    onLoad?: OnLoadUserData,
    options?: { update?: boolean },
  ) {
    if (!this._available) return Promise.resolve(null);
    return this.whenApiReady().then(canUse => {
      if (canUse) {
        // After the ping every blockchain call goes out at once.
        this.syncNodeTime().catch((e: unknown) => console.warn("[appInit] syncNodeTime failed:", e));
        this.actions!.addAccount(address);
        return this.loadUserData([address], onLoad, options);
      }
      return null;
    });
  }

  /**
   * Load own profile via SDK getuserprofile into userInfoFull.
   * Pass `{ update: true }` to bypass in-memory + IndexedDB cache and force a
   * network request — required during registration so a pre-confirm empty
   * cache entry cannot hide an already-published UserInfo.
   */
  loadUserData(
    stateAddresses: string[],
    onLoad?: OnLoadUserData,
    options?: { update?: boolean },
  ): Promise<UserData | null> {
    if (!this.psdk || !stateAddresses.length) return Promise.resolve(null);
    // Signature: load(addresses, light?, update?) — light=false keeps full profile.
    return this.psdk.userInfo.load(stateAddresses, false, options?.update ?? false).then(() => {
      // `psdk.userInfo.get()` returns undefined for addresses without an
      // on-chain UserInfo yet (e.g. right after register(), before the
      // blockchain confirms). The `as UserData` cast hides that — callers
      // used to dereference undefined and crash with "Invalid private key
      // or mnemonic" in the login flow. Guard the callback and the return
      // so downstream code can safely handle the absence.
      const raw = this.psdk!.userInfo.get(stateAddresses[0]);
      const userData = (raw ?? null) as UserData | null;
      if (onLoad && userData) {
        onLoad(userData);
      }
      return userData;
    });
  }

  /** Load user info for multiple addresses (for encryption key resolution).
   *  Original bastyon-chat uses light=true: psdk.userInfo.load(addresses, true, reload)
   *  This uses userInfoLight storage, queue-based processing, and maxcount=70.
   *  Pass update:true to bypass SDK cache and fetch fresh getuserprofile (e.g. key checks). */
  async loadUsersInfo(addresses: string[], options: { update?: boolean; requireVerified: true }): Promise<Record<string, Record<string, unknown>> | void>;
  async loadUsersInfo(addresses: string[], options?: { update?: boolean }): Promise<void>;
  async loadUsersInfo(addresses: string[], options?: { update?: boolean; requireVerified?: boolean }): Promise<Record<string, Record<string, unknown>> | void> {
    if (!addresses.length) return;
    if (!this.psdk) {
      if (options?.requireVerified) throw new Error("Participant profile service unavailable");
      return;
    }
    const profiles = this.psdk.userInfo;
    const update = options?.update ?? false;
    if (options?.requireVerified && profiles.supportsVerifiedProfiles) {
      return profiles.load(addresses, true, update, true);
    }
    await profiles.load(addresses, true, update);
    // Older cached SDK scripts cannot distinguish an unknown profile from a
    // failed request. The caller can still fall back to complete local keys.
    if (options?.requireVerified && addresses.some(id => !profiles.get(id))) {
      throw new Error("Participant profile lookup incomplete");
    }
  }

  /** Load user info for multiple addresses into full (non-light) cache.
   *  After this call, getUserData(address) will return the profile data. */
  async loadUsersBatch(addresses: string[]): Promise<void> {
    if (!this.psdk || !addresses.length) return;
    await this.psdk.userInfo.load(addresses);
  }

  /** Get cached user data by raw address */
  getUserData(address: string): UserData | null {
    if (!this.psdk) return null;
    try {
      return this.psdk.userInfo.get(address) as UserData | null;
    } catch {
      return null;
    }
  }

  /** Last getuserprofile row for this address before SDK cleanData (numeric id, k/keys). Requires prior loadUsersInfo. */
  getRawUserProfile(address: string): Record<string, unknown> | null {
    if (!this.psdk) return null;
    try {
      const raw = (
        this.psdk.userInfo as unknown as { getRawProfile?: (a: string) => unknown }
      ).getRawProfile?.(address);
      if (raw && typeof raw === "object") {
        return raw as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Load profiles via SDK then return raw RPC-shaped rows (same contract as former direct getuserprofile). */
  async loadUsersInfoRaw(addresses: string[]): Promise<Record<string, unknown>[]> {
    if (!this.psdk || !addresses.length) return [];
    try {
      await this.loadUsersInfo(addresses, { update: true });
      return addresses
        .map((addr) => this.getRawUserProfile(addr))
        .filter((p): p is Record<string, unknown> => p != null);
    } catch (e) {
      console.error("[appInit] loadUsersInfoRaw error:", e);
      return [];
    }
  }

  /** Normalize a raw `searchusers` RPC record into a local user shape. */
  private mapSearchUserRecords(
    records: Array<Record<string, unknown>>,
  ): Array<{ address: string; name: string; image: string }> {
    return records
      .map((info) => ({
        address: (info.address as string) ?? "",
        name: info.name ? decodeURI(info.name as string) : "",
        image: (info.i as string) ?? (info.image as string) ?? "",
      }))
      .filter((u) => u.address);
  }

  /** Search Pocketnet users by text query — calls the "searchusers" RPC.
   *
   *  WEE-65 (H3): the Bastyon SDK (`this.api`) only exists inside the Bastyon
   *  WebView. On standalone Android / Electron `_available` is false, so the old
   *  code threw `search_service_unavailable` and the user got an empty list with
   *  no way to find anyone by nick. We now fall back to the centralized
   *  cross-node RPC client ({@link callPocketnetRpc}) — the same failover path
   *  `getBlockHeight` uses — which works without the SDK globals. The SDK path
   *  is still tried first when available (richer, already-authenticated), then
   *  the direct node failover covers standalone and SDK-transport failures.
   *
   *  Still throws only when BOTH paths fail, so callers (useContacts) can fall
   *  through to the Matrix user_directory / local-cache tiers. */
  async searchUsers(query: string): Promise<Array<{ address: string; name: string; image: string }>> {
    await this.initApi();

    // Primary: Bastyon SDK Api (only present inside the Bastyon WebView).
    if (this._available && this.api) {
      try {
        const data = await this.api.rpc("searchusers", [query, "users"]);
        return this.mapSearchUserRecords((data as Array<Record<string, unknown>>) || []);
      } catch (e) {
        console.warn("[appInit] searchUsers via SDK failed — falling back to direct node failover:", e);
      }
    }

    // Fallback: direct searchusers with cross-node failover. Works on standalone
    // Android / Electron (no SDK globals) and recovers from SDK-transport errors.
    try {
      const envelope = await callPocketnetRpc<Array<Record<string, unknown>>>({
        method: "searchusers",
        parameters: [query, "users"],
      });
      const payload = unwrapRpcPayload(envelope);
      const records = Array.isArray(payload) ? payload : [];
      return this.mapSearchUserRecords(records);
    } catch (e) {
      console.error("[appInit] searchUsers error (all paths failed):", e);
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  /** Verbose raw transaction (`getrawtransaction txid 1`, as pocketnet's
   *  transactionview loads it); null when the node doesn't know it. */
  async loadTransaction(txid: string, update = false): Promise<Record<string, unknown> | null> {
    // psdk: same call + in-memory cache + request coalescing as Bastyon.
    // `update` bypasses that cache (re-polling a tx our node didn't have or
    // had only in the mempool). Rejects when the node doesn't know the txid.
    if (this.psdk) return this.psdk.transaction.load(txid, update);
    if (!this.api) {
      console.warn("[appInit] loadTransaction: api not available");
      return null;
    }
    const data = await this.api.rpc("getrawtransaction", [txid, 1]);
    const tx = Array.isArray(data) ? data[0] : data;
    if (!tx || typeof tx !== "object" || Object.keys(tx).length === 0) return null;
    return tx as Record<string, unknown>;
  }

  async loadPost(txid: string): Promise<BastyonPostData | null> {
    const cached = this.postCache.get(txid);
    if (cached) return cached;

    // psdk first: IndexedDB 'share' cache, batched getrawtransactionwithmessagebyid
    // and Bastyon's own decoding/XSS cleaning. The direct RPC parse below stays
    // as the fallback when psdk is missing (standalone) or fails.
    if (this.psdk) {
      try {
        await this.psdk.share.load([txid]);
        const share = this.psdk.share.get(txid);
        if (!share || share.deleted) return null;
        const post = shareToPostData(share);
        this.postCache.set(txid, post);
        return post;
      } catch (e) {
        console.warn("[appInit] loadPost via psdk failed, falling back to RPC:", e);
      }
    }

    if (!this.api) {
      console.warn("[appInit] loadPost: api not available");
      return null;
    }
    try {
      const data = await this.api.rpc("getrawtransactionwithmessagebyid", [[txid]]);

      // Response may be a single object or an array — normalize
      let raw: Record<string, unknown> | undefined;
      if (Array.isArray(data)) {
        raw = data[0] as Record<string, unknown> | undefined;
      } else if (data && typeof data === "object") {
        raw = data as Record<string, unknown>;
      }
      if (!raw) {
        console.warn("[appInit] loadPost: empty response for", txid);
        return null;
      }

      // Post content fields may be at top level or nested in 'msg'/'p'
      const content = (raw.msg ?? raw.p ?? raw) as Record<string, unknown>;

      const tryDecode = (val: unknown): string => {
        if (typeof val !== "string") return "";
        try { return decodeURIComponent(val); } catch { return val; }
      };

      const rawImages = content.i ?? content.images;
      const rawTags = content.t ?? content.tags;

      const post: BastyonPostData = {
        txid,
        address: (raw.address as string) ?? (content.address as string) ?? "",
        caption: tryDecode(content.c ?? content.caption),
        message: tryDecode(content.m ?? content.message),
        images: Array.isArray(rawImages) ? (rawImages as string[]) : [],
        url: tryDecode(content.u ?? content.url),
        tags: Array.isArray(rawTags) ? (rawTags as string[]) : [],
        settings: (content.s as { v?: string }) ?? (content.settings as { v?: string }) ?? {},
        time: (raw.time as number) ?? (content.time as number) ?? 0,
        scoreSum: Number(raw.scoreSum ?? raw.score ?? content.scoreSum ?? content.score ?? 0),
        scoreCnt: Number(raw.scoreCnt ?? raw.scnt ?? content.scoreCnt ?? content.scnt ?? 0),
        myVal: raw.myVal != null ? Number(raw.myVal) : (content.myVal != null ? Number(content.myVal) : undefined),
      };

      // Parse repost data — the original txid lives in `repost.v` or a bare
      // txid string, never `repost.txid` (WEE-101)
      const extracted = extractRepostTxid(
        raw.repost, content.repost, content.r, raw.relayedBy, raw.share, content.relayedBy,
      );
      if (extracted) {
        // Read content fields only from the payload the txid came from — an
        // unrelated object in the candidate list must not contribute fields.
        const repostRaw = (
          extracted.source && typeof extracted.source === "object" ? extracted.source : {}
        ) as Record<string, unknown>;
        const rc = (repostRaw.msg ?? repostRaw.p ?? repostRaw) as Record<string, unknown>;
        const rImages = rc.i ?? rc.images;
        const rTags = rc.t ?? rc.tags;
        post.repost = {
          txid: extracted.txid,
          address: (repostRaw.address as string) ?? (rc.address as string) ?? "",
          caption: tryDecode(rc.c ?? rc.caption),
          message: tryDecode(rc.m ?? rc.message),
          images: Array.isArray(rImages) ? (rImages as string[]) : [],
          url: tryDecode(rc.u ?? rc.url),
          tags: Array.isArray(rTags) ? (rTags as string[]) : [],
          settings: (rc.s as { v?: string }) ?? (rc.settings as { v?: string }) ?? {},
          time: (repostRaw.time as number) ?? (rc.time as number) ?? 0,
        };
        // Cache the repost under the original's txid only when the wrapper
        // actually carried its content — a bare {v: txid} stub would shadow
        // the real post and the nested PostCard would render it empty.
        if (hasPostContent(post.repost) && !this.postCache.has(extracted.txid)) {
          this.postCache.set(extracted.txid, post.repost);
        }
      } else if ([raw.repost, content.repost].some(isRepostMarker)) {
        // Only explicit repost fields count as an unresolved marker —
        // r/relayedBy/share can hold ratings, addresses or URLs (false flags).
        post.repostUnresolved = true;
      }

      this.postCache.set(txid, post);
      return post;
    } catch (e) {
      console.error("[appInit] loadPost error:", e);
      return null;
    }
  }

  /** Synchronous cache lookup — returns immediately or null */
  getCachedPost(txid: string): BastyonPostData | null {
    return this.postCache.get(txid) ?? null;
  }

  /** Collection preview for a shared collection link. Publications of the
   *  collection are not loaded — only its own data (cover, caption,
   *  description, author, publications count). Goes through psdk so the
   *  payload is cleaned exactly like in Bastyon. */
  async loadCollection(txid: string): Promise<BastyonCollectionData | null> {
    const cached = this.collectionCache.get(txid);
    if (cached) return cached;
    if (!this.psdk) {
      console.warn("[appInit] loadCollection: psdk not available");
      return null;
    }
    try {
      await this.psdk.collection.load([txid]);
      const raw = this.psdk.collection.get(txid);
      if (!raw || !raw.address) return null;

      const collection = toBastyonCollectionData(txid, raw);
      this.collectionCache.set(txid, collection);
      return collection;
    } catch (e) {
      console.error("[appInit] loadCollection error:", e);
      return null;
    }
  }

  getCachedCollection(txid: string): BastyonCollectionData | null {
    return this.collectionCache.get(txid) ?? null;
  }

  /** Cache a post from external source (e.g. channel feed) so PostCard finds it */
  cachePost(raw: Record<string, unknown>): void {
    const tryDecode = (val: unknown): string => {
      if (typeof val !== "string") return "";
      try { return decodeURIComponent(val); } catch { return val; }
    };
    const txid = (raw.txid as string) ?? "";
    if (!txid || this.postCache.has(txid)) return;

    const rawImages = raw.i ?? raw.images;
    const rawTags = raw.t ?? raw.tags;

    const post: BastyonPostData = {
      txid,
      address: (raw.address as string) ?? "",
      caption: tryDecode(raw.c ?? raw.caption),
      message: tryDecode(raw.m ?? raw.message),
      images: Array.isArray(rawImages) ? (rawImages as string[]) : [],
      url: tryDecode(raw.u ?? raw.url),
      tags: Array.isArray(rawTags) ? (rawTags as string[]) : [],
      settings: (raw.s as { v?: string }) ?? (raw.settings as { v?: string }) ?? {},
      time: Number(raw.time ?? 0),
      scoreSum: Number(raw.scoreSum ?? raw.score ?? 0),
      scoreCnt: Number(raw.scoreCnt ?? raw.scnt ?? 0),
      myVal: raw.myVal != null ? Number(raw.myVal) : undefined,
    };

    // Parse repost (shared post) data — original txid is `repost.v` or a bare
    // txid string, never `repost.txid` (WEE-101)
    const extracted = extractRepostTxid(raw.repost, raw.r, raw.relayedBy, raw.share);
    if (extracted) {
      // Read content fields only from the payload the txid came from — an
      // unrelated object in the candidate list must not contribute fields.
      const r = (
        extracted.source && typeof extracted.source === "object" ? extracted.source : {}
      ) as Record<string, unknown>;
      const rImages = r.i ?? r.images;
      const rTags = r.t ?? r.tags;
      post.repost = {
        txid: extracted.txid,
        address: (r.address as string) ?? "",
        caption: tryDecode(r.c ?? r.caption),
        message: tryDecode(r.m ?? r.message),
        images: Array.isArray(rImages) ? (rImages as string[]) : [],
        url: tryDecode(r.u ?? r.url),
        tags: Array.isArray(rTags) ? (rTags as string[]) : [],
        settings: (r.s as { v?: string }) ?? (r.settings as { v?: string }) ?? {},
        time: Number(r.time ?? 0),
      };
      // Cache the repost under the original's txid only when the feed item
      // actually carried its content — a bare {v: txid} stub would shadow
      // the real post and the nested PostCard would render it empty.
      if (hasPostContent(post.repost) && !this.postCache.has(extracted.txid)) {
        this.postCache.set(extracted.txid, post.repost);
      }
    } else if (isRepostMarker(raw.repost)) {
      // Only the explicit repost field counts as an unresolved marker —
      // r/relayedBy/share can hold ratings, addresses or URLs (false flags).
      post.repostUnresolved = true;
    }

    this.postCache.set(txid, post);
  }

  async loadPostComments(txid: string, userAddress?: string): Promise<PostComment[]> {
    if (!this.api) return [];

    const parseComments = (data: unknown) => parseCommentsResponse(data, txid);

    try {
      const addr = userAddress || "";
      console.log("[appInit] loadPostComments: txid=", txid, "addr=", addr, "api available=", !!this.api);

      // SDK bulk format: getcomments(['', '', userAddress, [txids]])
      const data = await this.api.rpc("getcomments", ["", "", addr, [txid]]);
      console.log("[appInit] loadPostComments bulk response:", JSON.stringify(data)?.slice(0, 500));
      const comments = parseComments(data);
      if (comments.length > 0) return comments;

      // Fallback: satolist single-post format: getcomments([txid, '', userAddress])
      const data2 = await this.api.rpc("getcomments", [txid, "", addr]);
      console.log("[appInit] loadPostComments fallback response:", JSON.stringify(data2)?.slice(0, 500));
      return parseComments(data2);
    } catch (e) {
      console.error("[appInit] loadPostComments error:", e);
      return [];
    }
  }

  /** Load comments by their own txids — Bastyon's psdk.comment.load:
   *  getcomments(['', '', userAddress, ids]). Deleted comments come back
   *  flagged `deleted`. */
  async loadCommentsByIds(ids: string[], userAddress?: string): Promise<PostComment[]> {
    if (!this.api || !ids.length) return [];
    try {
      const data = await this.api.rpc("getcomments", ["", "", userAddress || "", ids]);
      return parseCommentsResponse(data, "");
    } catch (e) {
      console.error("[appInit] loadCommentsByIds error:", e);
      return [];
    }
  }

  /** The logged-in user's Bastyon address, or "" when nobody is logged in. */
  private currentUserAddress(): string {
    const value = this.pocketnetInstance?.user?.address?.value;
    return typeof value === "string" ? value : "";
  }

  /**
   *  Fetch the current user's own score for a post.
   *
   *  Requests are coalesced within a short window and dispatched through the
   *  SDK's `myScore.load`, which batches into a single `getpagescores` RPC and
   *  caches results in IndexedDB (per-user, ~12h). The `address` param is kept
   *  for signature compatibility — the SDK derives the address from
   *  `POCKETNETINSTANCE.user.address.value`. */
  loadMyPostScore(txid: string, _address?: string, update = false): Promise<number | null> {
    if (!this.psdk || !txid) return Promise.resolve(null);

    // getpagescores requires the user's address as a string second arg — skip
    // the batch entirely when nobody is logged in (avoids a null-address RPC).
    if (!this.currentUserAddress()) return Promise.resolve(null);

    // An explicit refresh forces a cache-bypassing batch.
    if (update) this.scoreFlushUpdate = true;

    return new Promise<number | null>((resolve) => {
      const waiters = this.pendingScores.get(txid);
      if (waiters) {
        waiters.push(resolve);
      } else {
        this.pendingScores.set(txid, [resolve]);
      }

      if (this.scoreFlushTimer === null) {
        this.scoreFlushTimer = setTimeout(() => {
          void this.flushScores();
        }, SCORE_BATCH_WINDOW_MS);
      }
    });
  }

  private async flushScores(): Promise<void> {
    this.scoreFlushTimer = null;
    const batch = this.pendingScores;
    const update = this.scoreFlushUpdate;
    this.pendingScores = new Map<string, Array<(v: number | null) => void>>();
    this.scoreFlushUpdate = false;

    const txids = Array.from(batch.keys());
    if (!txids.length) return;

    const resolveAll = (fn: (txid: string) => number | null) => {
      for (const [txid, waiters] of batch) {
        const value = fn(txid);
        for (const waiter of waiters) waiter(value);
      }
    };

    if (!this.psdk) {
      resolveAll(() => null);
      return;
    }

    try {
      const result = await this.psdk.myScore.load(txids, [], update);
      resolveAll((txid) => {
        const rec = result?.[txid];
        return rec && rec.value != null ? Number(rec.value) : null;
      });
    } catch (e) {
      console.error("[appInit] loadMyPostScore batch error:", e);
      resolveAll(() => null);
    }
  }

  async submitUpvote(txid: string, value: number, _address: string): Promise<boolean> {
    if (!this.actions || !this.psdk) return false;
    try {
      // psdk exposes node.shares / share via SDK globals — use any to bypass missing types
      const sdk = this.psdk as any;
      const shareData = await new Promise<any>((resolve) => {
        sdk.node.shares.getbyid([txid], () => {
          resolve(sdk.share.get(txid));
        });
      });
      if (!shareData) return false;
      const upvoteShare = shareData.upvote(value);
      if (!upvoteShare) return false;
      await (this.actions as any).addActionAndSendIfCan(upvoteShare);
      return true;
    } catch (e) {
      console.error("[appInit] submitUpvote error:", e);
      return false;
    }
  }

  async submitComment(txid: string, message: string, parentId?: string, userAddress?: string): Promise<boolean> {
    if (!this.actions || !this.api) {
      console.error("[appInit] submitComment: actions/api not available");
      return false;
    }
    try {
      // Ensure node time is synced and actions are prepared before sending
      await this.syncNodeTime();

      // Comment is a global Pocketnet SDK class from kit.js
      const PocketComment = (window as any).Comment;
      if (!PocketComment || typeof PocketComment !== "function") {
        console.error("[appInit] submitComment: Comment class not found on window");
        return false;
      }

      const comment = new PocketComment(txid);

      // Set message content
      if (typeof comment.message?.set === "function") {
        comment.message.set(message);
      } else {
        comment.msg = message;
      }

      // Set parent for reply threads
      if (parentId) comment.parentid = parentId;

      // Ensure account is registered in actions system
      const addr = userAddress || undefined;
      if (addr) {
        (this.actions as any).addAccount(addr);
      }

      // Submit with priority=2 (normal), matching pocketnet's comments.send()
      const result = await (this.actions as any).addActionAndSendIfCan(
        comment,
        2,        // priority — same as pocketnet
        addr,     // user address for tx signing
        { rejectIfError: ["actions_noinputs_wait"] }
      );
      console.log("[appInit] submitComment: action result:", !!result);
      return !!result;
    } catch (e) {
      console.error("[appInit] submitComment error:", e);
      return false;
    }
  }

  /** Check if a username is already taken via getuseraddress RPC.
   *  Returns the address that owns the name, or null if the name is free. */
  async checkUsernameExists(name: string): Promise<string | null> {
    if (!this.api) return null;
    try {
      await this.initApi();
      await this.waitForApiReady();
      const result = await this.api.rpc("getuseraddress", [name]);
      if (result && Array.isArray(result) && result.length > 0 && result[0]?.address) {
        return result[0].address as string;
      }
      return null;
    } catch {
      // RPC error (e.g. name not found) means the name is available
      return null;
    }
  }

  /** Check if address has unspent outputs (PKOIN balance) via txunspent RPC.
   *  Used to verify that free registration PKOIN has arrived before broadcasting UserInfo.
   *
   *  `hintNode` pins the FIRST attempt to the node that emitted the
   *  blockchain-ws "transaction" event for this address (see stores.ts's
   *  onTransaction handler) — the node that already indexed the incoming tx,
   *  working around node-to-node replication lag where a round-robined RPC
   *  can still see an empty txunspent right after the WS event fires. The
   *  Actions SDK disables cross-node retry entirely once a node is pinned
   *  (`fnode`, see api.js rpc()), so a bad/stale hint must not strand the
   *  caller — always fall back to the normal failover call on a miss. */
  async checkUnspents(address: string, hintNode?: string | null): Promise<boolean> {
    if (!this.api) return false;
    try {
      await this.initApi();
      await this.waitForApiReady();

      if (hintNode) {
        try {
          const pinned = await withTimeout(
            this.api.rpc("txunspent", [[address], 1, 9999999], { fnode: hintNode }),
            REGISTRATION_RPC_TIMEOUT,
            "checkUnspents(pinned)",
          );
          if (Array.isArray(pinned) && pinned.length > 0) return true;
        } catch (e) {
          console.warn("[appInit] checkUnspents: pinned-node check failed, falling back to failover:", e);
        }
      }

      const data = await this.api.rpc("txunspent", [[address], 1, 9999999]);
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  }

  /** Check the Actions system's account registration status.
   *  Uses Account.getStatus() — same as pocketnet's user.userRegistrationStatus().
   *  Returns: 'registered', 'in_progress_transaction', 'in_progress_hasUnspents',
   *  'in_progress_wait_unspents', 'not_in_progress', 'not_in_progress_no_processing' */
  getAccountRegistrationStatus(): string {
    if (!this.actions) return 'not_available';
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const account = (this.actions as any).getCurrentAccount?.();
      if (account?.getStatus) return account.getStatus();
      return 'not_available';
    } catch {
      return 'not_available';
    }
  }

  /** Check if user account exists on the blockchain via getuserstate RPC.
   *  Fallback check — works regardless of Actions system state.
   *  When fnode is provided, the request is pinned to that specific node —
   *  this avoids stale cache on a different node after registration broadcast.
   *  Returns true if the account is confirmed, false if still pending. */
  async checkUserRegistered(address: string, fnode?: string | null): Promise<boolean> {
    if (!this.api) return false;
    try {
      await this.initApi();
      const rpcOptions = fnode ? { fnode } : undefined;
      if (fnode) {
        console.log("[appInit] checkUserRegistered: pinning getuserstate to fnode =", fnode);
      }
      const result = await this.api.rpc("getuserstate", [address], rpcOptions);
      if (!result) return false;
      // getuserstate may return an object {address: ...} or an array [{address: ...}]
      if (Array.isArray(result)) {
        return result.length > 0 && !!(result[0] as Record<string, unknown>)?.address;
      }
      return !!(result as Record<string, unknown>).address;
    } catch {
      // error code -5 means user not found yet
      return false;
    }
  }

  async getSubscribesChannels(
    address: string,
    blockNumber = 0,
    page = 0,
    pageSize = 20
  ): Promise<{ channels: any[]; height: number } | undefined> {
    try {
      // Centralized RPC client with node failover — node 1 returning 502 must
      // not sink the whole request (it used to be pinned to a single node).
      // No `options.node` pin: pinning one backend node (94.156.128.149 before
      // WEE-13) made every gateway proxy hit the same backend, so one dead
      // backend failed all mirrors identically. Each gateway now picks its own
      // healthy default backend.
      // Waits for the boot proxy ping like the other blockchain calls; goes
      // ahead without it (failover client below) when no proxy answered.
      await this.whenApiReady().catch(() => false);
      const envelope = await callPocketnetRpc<{ height?: number; channels?: unknown[] }>({
        method: "getsubscribeschannels",
        parameters: [address, blockNumber, page, pageSize],
      });
      if (envelope.error) {
        console.error("[appInit] getSubscribesChannels RPC error:", envelope.error);
        return undefined;
      }
      const result = unwrapRpcPayload(envelope);
      return {
        height: result.height ?? 0,
        channels: result.channels ?? [],
      };
    } catch (e) {
      console.error("[appInit] getSubscribesChannels error (all nodes failed):", e);
      return undefined;
    }
  }

  /**
   * One page of an author's feed. Asked through `rpc-ex`, which also returns
   * the PeerTube video objects of the page (seeded into the playback sources
   * cache — no per-video API call) and profiles of the authors involved (post
   * authors, last commenters). Nodes without `rpc-ex` fall back to `rpc`.
   */
  async getProfileFeed(
    authorAddress: string,
    options?: { height?: number; startTxid?: string; count?: number }
  ): Promise<ProfileFeedPage> {
    const opts = options ?? {};
    const parameters = [
      Number(opts.height ?? 0),
      opts.startTxid ?? "",
      opts.count ?? 10,
      "",   // lang
      [],   // tagsfilter
      [],   // type
      [],   // reserved
      [],   // reserved
      [],   // tagsexcluded
      "",   // keyword
      authorAddress,
    ];
    type FeedPayload = unknown[] | { contents?: unknown[]; videos?: Record<string, unknown>; users?: unknown[] };
    const ask = (endpoint: "rpc" | "rpc-ex") =>
      callPocketnetRpc<FeedPayload>({ method: "getprofilefeed", parameters, endpoint });
    try {
      let envelope;
      try {
        envelope = await ask("rpc-ex");
        if (envelope.error) throw new Error(String(envelope.error));
      } catch (e) {
        console.warn("[appInit] getProfileFeed rpc-ex failed, plain rpc:", e);
        envelope = await ask("rpc");
      }
      if (envelope.error) {
        console.error("[appInit] getProfileFeed RPC error:", envelope.error);
        return { contents: [], users: [] };
      }
      const result = unwrapRpcPayload(envelope);
      if (Array.isArray(result)) return { contents: result, users: [] };
      primePeerTubeSources(result?.videos);
      return {
        contents: result?.contents ?? [],
        users: Array.isArray(result?.users) ? (result.users as Record<string, unknown>[]) : [],
      };
    } catch (e) {
      console.error("[appInit] getProfileFeed error (all nodes failed):", e);
      return { contents: [], users: [] };
    }
  }

  waitForApiReady() {
    if (!this.api) return Promise.resolve(false);
    return this.api.wait.ready("use", 1000).then(() => {
      return this.api!.ready.use;
    });
  }
}

export const createAppInitializer = (): AppInitializer => {
  return new AppInitializer(PocketnetInstance);
};
