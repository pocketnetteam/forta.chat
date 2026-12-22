import { computed, onMounted, onUnmounted, ref, type Ref, type ComputedRef } from "vue";
import { useCallStore } from "@/entities/call";
import { isWeb } from "@/shared/lib/platform";

/** How often a visible tab re-checks `version.json` against the bundled build id. */
export const WEB_APP_UPDATE_POLL_MS = 5 * 60_000;

export type WebAppUpdateOptions = {
  /** Override the default `isWeb && !import.meta.env.DEV` gate (tests). */
  enabled?: boolean;
  /** Bundled build id; defaults to `import.meta.env.VITE_BUILD_ID`. */
  buildId?: string;
  fetchFn?: typeof fetch;
  pollIntervalMs?: number;
  /** Injected for tests — defaults to `location.reload`. */
  reloadFn?: () => void;
};

export type WebAppUpdateApi = {
  pending: Ref<boolean>;
  shouldShow: ComputedRef<boolean>;
  reload: () => void;
  /** Manual check (also used by the visibility / interval hooks). */
  checkForUpdate: () => Promise<void>;
};

/** Read `buildId` from a version.json payload; null when missing/invalid. */
export function parseRemoteBuildId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const id = (data as { buildId?: unknown }).buildId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function isBuildIdMismatch(local: string, remote: string | null): boolean {
  if (!local || !remote) return false;
  return local !== remote;
}

/**
 * Detect a new web deploy (version.json mismatch) or a stale Vite chunk
 * (`vite:preloadError`) and expose a reload CTA — deferred while a call is live.
 * No-ops outside plain web / in Vite dev (unless `enabled: true`).
 */
export function useWebAppUpdate(options: WebAppUpdateOptions = {}): WebAppUpdateApi {
  const enabled =
    options.enabled ?? (isWeb && !import.meta.env.DEV);
  const localBuildId =
    options.buildId ?? (import.meta.env.VITE_BUILD_ID as string | undefined) ?? "";
  const fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  const pollIntervalMs = options.pollIntervalMs ?? WEB_APP_UPDATE_POLL_MS;
  const reloadFn = options.reloadFn ?? (() => {
    location.reload();
  });

  const pending = ref(false);
  const callStore = useCallStore();
  const shouldShow = computed(() => pending.value && !callStore.hasLiveCall);

  const markPending = () => {
    pending.value = true;
  };

  // Keep the import rejection intact for callers that handle chunk failures.
  const onPreloadError = markPending;

  const checkForUpdate = async (): Promise<void> => {
    if (!enabled || !localBuildId || pending.value) return;
    try {
      const res = await fetchFn(`./version.json?_=${Date.now()}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const remote = parseRemoteBuildId(await res.json());
      if (isBuildIdMismatch(localBuildId, remote)) markPending();
    } catch {
      // Network blips are not an update signal.
    }
  };

  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const onVisibility = () => {
    if (document.visibilityState === "visible") void checkForUpdate();
  };

  onMounted(() => {
    if (!enabled) return;
    window.addEventListener("vite:preloadError", onPreloadError);
    document.addEventListener("visibilitychange", onVisibility);
    void checkForUpdate();
    pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") void checkForUpdate();
    }, pollIntervalMs);
  });

  onUnmounted(() => {
    if (!enabled) return;
    window.removeEventListener("vite:preloadError", onPreloadError);
    document.removeEventListener("visibilitychange", onVisibility);
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  });

  return {
    pending,
    shouldShow,
    // A leaving banner can still receive a click after a call starts.
    reload: () => {
      if (!callStore.hasLiveCall) reloadFn();
    },
    checkForUpdate,
  };
}
