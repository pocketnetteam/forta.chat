<script setup lang="ts">
import { migrateAll } from "@/entities/auth/model/storage-migration";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";

// Run storage migration before any store initialization
migrateAll();
import { useToast } from "@/shared/lib/use-toast";
import Toast from "@/shared/ui/toast/Toast.vue";
import TitleBar from "@/widgets/title-bar/TitleBar.vue";
import LockedTitleBar from "@/widgets/title-bar/LockedTitleBar.vue";
import VoicePlayerBar from "@/widgets/voice-player-bar/VoicePlayerBar.vue";
import IncomingCallModal from "@/features/video-calls/ui/IncomingCallModal.vue";
import CallWindow from "@/features/video-calls/ui/CallWindow.vue";
import CallStatusBar from "@/features/video-calls/ui/CallStatusBar.vue";
import CallFeedbackHost from "@/features/video-calls/ui/CallFeedbackHost.vue";
import { BugReportModal } from "@/features/bug-report";
import PermissionDeniedModal from "@/features/video-calls/ui/PermissionDeniedModal.vue";
import QuickSearchModal from "@/features/search/ui/QuickSearchModal.vue";
import { JoinRoomPreviewModal } from "@/features/join-room";
import { handleSdkSync } from "@/features/sync-status";
import { getElectronAPI, isAndroid, isElectron, isIOS, isNative } from "@/shared/lib/platform";
import { useRouter } from "vue-router";
import { initAndroidBackListener, useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import { initShareTargetListener, consumeShareData, saveShareData, type ExternalShareData } from "@/shared/lib/share-target";
import RegistrationStepper from "@/features/auth/ui/RegistrationStepper.vue";
import { AppDownloadBanner } from "@/features/app-download-banner";
import { WebUpdateBanner } from "@/features/web-update-banner";
import { ProxyLocalOfferDialog } from "@/features/settings";
import { QrConnectHost, useQrConnectStore } from "@/features/qr-connect";
import {
  BugReportStatusSheet,
  useBugReportStatus,
  shouldCheckOnBoot,
  markBootCheckCompleted,
} from "@/features/bug-report";
import { useI18n } from "@/shared/lib/i18n";

import {
  installKeyboardDismiss,
  useKeyboardInsets,
} from "@/shared/lib/keyboard";
import { useResumeRedirect } from "@/shared/lib/composables/use-resume-redirect";
import { openHiddenFolder, watchHiddenFolder } from "@/features/hidden-chats";
import { useUnreadDocumentTitle } from "@/shared/lib/composables/use-unread-document-title";
import { useElectronUnreadBadge } from "@/shared/lib/composables/use-electron-unread-badge";
import { appLocked } from "@/shared/lib/app-lock";
import { isHiddenChat } from "@/shared/lib/hidden-chats";
import { currentVault, isVaultOn, vaultRevision } from "@/shared/lib/vault";
import { watchNativeChatRules } from "@/app/model/native-chat-rules";
import { registerDeepLinkHandlers } from "@/app/providers/initializers/deep-link-handler";
import { setNotificationClickHandler } from "@/shared/lib/notifications/web-notifier";
import { JOIN_ROOM_REQUEST_EVENT } from "@/shared/lib/join-room-request";
import { OPEN_LINK_EVENT } from "@/shared/lib/open-link-request";
import { openWhenListed } from "./model/open-when-listed";
import { AppPages, AppRoutes, EAppProviders } from "./providers";

const { t } = useI18n();

const { message: toastMessage, type: toastType, show: toastShow, toast: showToast } = useToast();

provide(EAppProviders.AppRoutes, AppRoutes);
provide(EAppProviders.AppPages, AppPages);

const authStore = useAuthStore();
authStore.setSyncStatusCallback(handleSdkSync);
const chatStore = useChatStore();
const qrConnect = useQrConnectStore();
// A code or a link that comes while the app is locked opens after it.
qrConnect.waitWhile(() => appLocked.value);
const router = useRouter();

// On resume after >60s background, return to chat list (unless in a call or already there).
useResumeRedirect();

// Keep browser tab title in sync with total unread: "(N) Forta Chat" when N > 0.
useUnreadDocumentTitle();
// Electron: mirror totalUnread onto the dock / taskbar badge.
useElectronUnreadBadge();

const retryError = ref("");

const registrationErrorType = computed<'username' | 'timeout' | 'network' | null>(() => {
  if (authStore.registrationUsernameError) return 'username';
  if (authStore.registrationErrorMessage === 'timeout') return 'timeout';
  if (authStore.registrationErrorMessage === 'network') return 'network';
  return null;
});

const handleRetryRegistration = () => {
  retryError.value = "";
  authStore.retryRegistration();
};

const handleRetryUsername = async (newName: string) => {
  const trimmed = newName.trim();
  if (!trimmed) return;
  retryError.value = "";
  try {
    const owner = await authStore.checkUsername(trimmed);
    if (owner) {
      retryError.value = t("register.nameTaken");
      return;
    }
    await authStore.retryRegistrationWithNewName(trimmed);
  } catch (e) {
    retryError.value = e instanceof Error ? e.message : t("register.registrationFailed");
    console.error("[App] retry username failed:", e);
  }
};

const handleCancelRegistration = async () => {
  try {
    await authStore.cancelRegistration();
    await router.replace({ name: "RegisterPage" });
  } catch (e) {
    console.error("[App] cancel registration failed:", e);
  }
};

// The PIN lock: loaded only when there is a PIN.
const hasPin = computed(() => {
  void vaultRevision.value;
  return isVaultOn();
});
const AppLockLayer = defineAsyncComponent(async () => (await import("@/features/app-lock")).AppLockLayer);

/** Links, shares and tapped notifications wait until the account is ready and
 *  somebody has unlocked the app. */
const canOpenChats = () => authStore.isAuthenticated && authStore.matrixReady && !appLocked.value;

if (isAndroid) watchNativeChatRules();
watchHiddenFolder();

// Pending roomId consumed from deep-link storage — the preview modal driver.
const pendingJoinRoomId = ref<string | null>(null);

const processJoinRoom = () => {
  if (!canOpenChats()) return;

  const roomId = localStorage.getItem("bastyon-chat-join-room");
  if (!roomId) return;
  localStorage.removeItem("bastyon-chat-join-room");

  // If the user is already in this room, skip the preview and jump straight
  // there — opening a modal would be jarring.
  const existing = chatStore.rooms.find((r) => r.id === roomId);
  if (existing) {
    chatStore.setActiveRoom(roomId);
    router.push({ name: "ChatPage" });
    return;
  }

  pendingJoinRoomId.value = roomId;
};

const confirmJoinRoom = async () => {
  const roomId = pendingJoinRoomId.value;
  if (!roomId) return;
  pendingJoinRoomId.value = null;

  const result = await chatStore.joinRoomById(roomId);
  if (result.ok) {
    router.push({ name: "ChatPage" });
    showToast(t("joinRoom.success"), "success");
    return;
  }
  // Map the typed reason to a canned i18n key. Only the "unknown" branch
  // keeps the raw SDK message — everything else gets a localized toast.
  let message: string;
  switch (result.reason) {
    case "banned":
      message = t("joinRoom.errorBanned");
      break;
    case "forbidden":
      message = t("joinRoom.errorForbidden");
      break;
    case "not_found":
      message = t("joinRoom.errorNotFound");
      break;
    case "invalid_id":
      message = t("joinRoom.errorInvalidId");
      break;
    default:
      message = result.errorMessage || t("joinRoom.errorUnknown");
  }
  showToast(message, "error");
};

const cancelJoinRoom = () => {
  pendingJoinRoomId.value = null;
};

// Handle push notification tap → navigate to specific chat room
// WEE-44 / forta-bugs#790: the tap target is unambiguously the chat itself,
// not the room list. Two changes from the previous flow:
//   1. setActiveRoom BEFORE the route push — so the ChatPage paints the
//      correct room on first frame instead of briefly flashing the list
//      view while the watcher catches up.
//   2. router.replace (not push) when the current route is the chat list
//      so the device "Back" button doesn't strand the user on the list
//      they never asked to see.
/** When the waiting room was asked for: a PIN entered since then opens a hidden chat as well. */
let pushRoomTappedAt = Number.NEGATIVE_INFINITY;

const processPushOpenRoom = (roomId: string, tappedAt = performance.now()) => {
  if (!canOpenChats()) {
    // Defer until Matrix is ready and the app is unlocked
    localStorage.setItem("bastyon-chat-push-room", roomId);
    pushRoomTappedAt = tappedAt;
    return;
  }
  // Kick Matrix sync immediately — WebView may have been suspended in background
  import("@/entities/matrix").then(({ getMatrixClientService }) => {
    getMatrixClientService().client?.retryImmediately();
  }).catch(() => {});

  const openChat = () => {
    chatStore.setActiveRoom(roomId);
    const target = { name: "ChatPage" } as const;
    // Use replace only when we're already on ChatPage — that just swaps the
    // active room without polluting history with the previous chat. For any
    // other origin (Settings, Profile, Welcome…) keep push so the user's
    // navigation stack is preserved and device Back returns where they came
    // from. Either way the route never lands on a chat-list step (#790).
    const currentName = router.currentRoute.value.name;
    if (currentName === "ChatPage") {
      router.replace(target);
    } else {
      router.push(target);
    }
  };
  const navigateToChat = () => {
    // Tapped while locked, then opened with the PIN of a single account: not a word about the others.
    const isElsewhere = currentVault()?.scope === "account"
      && ![...lists.sortedRooms, ...chatStore.rooms].some((r) => r.id === roomId);
    if (isElsewhere) return;
    if (isHiddenChat(roomId)) void openHiddenFolder(openChat, { since: tappedAt });
    else openChat();
  };

  // A hidden chat is in a list of its own, and need not wait longer than others for its question.
  const lists = {
    get roomsInitialized() { return chatStore.roomsInitialized; },
    get sortedRooms() { return [...chatStore.sortedRooms, ...chatStore.hiddenRooms]; },
  };
  openWhenListed(lists, roomId, navigateToChat);
};

const processPendingPushRoom = () => {
  const roomId = localStorage.getItem("bastyon-chat-push-room");
  if (!roomId || !canOpenChats()) return;
  localStorage.removeItem("bastyon-chat-push-room");
  processPushOpenRoom(roomId, pushRoomTappedAt);
};

const processExternalShare = (data?: ExternalShareData) => {
  const shareData = data || consumeShareData();
  if (!shareData) return;

  if (!canOpenChats()) {
    saveShareData(shareData);
    return;
  }

  if (!chatStore.roomsInitialized) {
    const unwatch = watch(
      () => chatStore.roomsInitialized,
      (ready) => {
        if (ready) {
          unwatch();
          chatStore.initExternalShare(shareData);
          router.push({ name: "ChatPage" });
        }
      },
      { immediate: true },
    );
    return;
  }

  chatStore.initExternalShare(shareData);
  router.push({ name: "ChatPage" });
};

if (isNative) {
  // A tap that has started the app came before the PIN, which was asked for first.
  const START_MS = 60_000;
  window.addEventListener('push:openRoom', ((e: CustomEvent) => {
    const roomId = e.detail?.roomId;
    if (roomId) processPushOpenRoom(roomId, performance.now() - (e.detail.isFromStart ? START_MS : 0));
  }) as EventListener);
}

// Watch for Matrix becoming ready (e.g., after registration poll completes)
// and for the app being unlocked
watch(
  () => authStore.matrixReady && !appLocked.value,
  (ready) => {
    if (ready) {
      if (localStorage.getItem("bastyon-chat-join-room")) processJoinRoom();
      processPendingPushRoom();
      const pendingShare = consumeShareData();
      if (pendingShare) processExternalShare(pendingShare);
    }
  },
);

const isMobile = ref(window.innerWidth < 768);
const onResize = () => { isMobile.value = window.innerWidth < 768; };

// ─── Bug-report sheet: auto-open from local cache on version change / 3-day idle ───
const {
  allIssues: bugStatusIssues,
  sheetOpen: bugStatusSheetOpen,
  loadAllIssues: loadBugIssues,
  openSheet: openBugStatusSheet,
  closeSheet: closeBugStatusSheet,
  resetState: resetBugStatus,
} = useBugReportStatus();

let pendingBugCheck = false;

function runBugStatusCheck() {
  if (!authStore.address) return;
  if (!shouldCheckOnBoot()) return;
  loadBugIssues(authStore.address);
  if (bugStatusIssues.value.length > 0) {
    pendingBugCheck = true;
    openBugStatusSheet();
  } else {
    markBootCheckCompleted();
  }
}

function handleBugStatusSheetClose() {
  closeBugStatusSheet();
  if (pendingBugCheck) {
    markBootCheckCompleted();
    pendingBugCheck = false;
  }
}

let bugStatusCheckTriggered = false;
watch(
  () => authStore.address,
  (addr) => {
    if (addr && !bugStatusCheckTriggered) {
      bugStatusCheckTriggered = true;
      try {
        runBugStatusCheck();
      } catch (e) {
        console.warn("[App] bug status check failed:", e);
      }
    }
  },
  { immediate: true },
);

// Reset on logout so another account on the same tab starts clean.
watch(
  () => authStore.isAuthenticated,
  (isAuthed, was) => {
    if (was && !isAuthed) resetBugStatus();
  },
);

const showQuickSearch = ref(false);

// Android back: close quick search
useAndroidBackHandler("quick-search", 95, () => {
  if (!showQuickSearch.value) return false;
  showQuickSearch.value = false;
  return true;
});

const handleGlobalKeydown = (e: KeyboardEvent) => {
  if (appLocked.value) return;
  if ((e.metaKey || e.ctrlKey) && e.key === "k") {
    e.preventDefault();
    showQuickSearch.value = !showQuickSearch.value;
  }
  if (e.key === "Escape" && showQuickSearch.value) {
    showQuickSearch.value = false;
  }
};

const requestJoin = (roomId: string) => {
  localStorage.setItem("bastyon-chat-join-room", roomId);
  if (authStore.isAuthenticated && authStore.matrixReady) {
    processJoinRoom();
  }
};

// Room link cards in messages (requestJoinRoom) — same pipeline as /join links.
const onJoinRoomRequest = (e: Event) => {
  const roomId = (e as CustomEvent<{ roomId?: string }>).detail?.roomId;
  if (roomId) requestJoin(roomId);
};

const onOpenLink = (e: Event) => {
  const link = (e as CustomEvent<unknown>).detail;
  if (typeof link === "string") qrConnect.openText(link);
};

onMounted(async () => {
  window.addEventListener("resize", onResize);
  window.addEventListener("keydown", handleGlobalKeydown);
  window.addEventListener(JOIN_ROOM_REQUEST_EVENT, onJoinRoomRequest);
  window.addEventListener(OPEN_LINK_EVENT, onOpenLink);

  // Deep-link handlers: Capacitor's appUrlOpen / Electron deep-link:open are
  // already wired from main.ts. Now that the router is mounted, install the
  // actual invite/join callbacks — any URLs buffered during cold-start drain
  // here. The router's /invite and /join end in the same two pipelines:
  // the QR screens, which wait for a sign-in themselves, and processJoinRoom.
  registerDeepLinkHandlers({
    onInvite: ({ address }) => qrConnect.openPerson(address),
    onJoin: ({ roomId }) => requestJoin(roomId),
    onPairing: (target) => qrConnect.openPairing(target),
    onMalformed: () => {
      console.warn("[App] malformed forta deep-link");
      showToast(t("invite.malformed"), "error");
    },
  });

  // OS notification banner click → focus + open the room (web + Electron).
  setNotificationClickHandler((roomId) => {
    processPushOpenRoom(roomId);
  });
  // Initialize Android hardware back button handler
  initAndroidBackListener();

  // Soft keyboard: single owner — iOS CSS vars from @capacitor/keyboard,
  // Android visualViewport cross-check (MainActivity remains primary),
  // iOS outside-tap dismiss. See src/shared/lib/keyboard/.
  useKeyboardInsets();
  installKeyboardDismiss();

  // Initialize Android Share Target listener
  initShareTargetListener((data) => processExternalShare(data));

  // Mark platform on <html> for CSS adjustments (Electron drag regions /
  // traffic light padding). The keyboard padding is no longer per-platform:
  // `.safe-bottom` reads --app-bottom-inset, which Android and iOS both
  // publish with the same meaning.
  if (isIOS) {
    document.documentElement.classList.add("is-ios");
  }
  const electronAPI = getElectronAPI();
  if (electronAPI?.isElectron) {
    document.documentElement.classList.add("is-electron");
    if (electronAPI.platform === "darwin") {
      document.documentElement.classList.add("is-electron-mac");
    }
  }

  // WEE-102: on reload, hydrate local contact aliases from Dexie BEFORE the
  // (network) profile fetch + Matrix init below. Offline, fetchUserInfo can
  // stall and initMatrix's own hydration would never run, so renamed contacts
  // would show raw nicknames forever. Reading Dexie needs no connectivity.
  authStore.hydrateLocalAliasesEarly().catch(() => { /* best-effort */ });

  // With the own profile (keys + id) cached by an earlier session, Matrix does
  // not need the Bastyon proxy: start it right away and let the profile load
  // alongside. Without the cache (first start, cleared storage) the profile
  // must arrive first, as before.
  const profileLoad = authStore.fetchUserInfo().catch((e) => {
    console.error("[App] fetchUserInfo error:", e);
  });
  const startMatrixWithoutProfile = authStore.isAuthenticated
    && !authStore.registrationPending
    && authStore.hasCachedOwnProfile();
  if (!startMatrixWithoutProfile) await profileLoad;

  // If registration is still pending from a previous session, resume polling
  if (authStore.isAuthenticated && authStore.registrationPending) {
    authStore.resumeRegistrationPoll();
  } else if (authStore.isAuthenticated && !authStore.matrixReady) {
    // Initialize Matrix on reload if already logged in
    await authStore.initMatrix();
  } else if (!authStore.isAuthenticated) {
    // Signed out: pushers an older build left behind must not ring here.
    import("@/shared/lib/push")
      .then(({ pushService }) => pushService.settleSignedOutLaunch())
      .catch((e) => console.warn("[App] push settle for signed-out launch failed:", e));
  }

  // Process join links after Matrix is ready (and the profile, as before)
  await profileLoad;
  processJoinRoom();
});

onUnmounted(() => {
  window.removeEventListener("resize", onResize);
  window.removeEventListener(JOIN_ROOM_REQUEST_EVENT, onJoinRoomRequest);
  window.removeEventListener(OPEN_LINK_EVENT, onOpenLink);
  window.removeEventListener("keydown", handleGlobalKeydown);
  setNotificationClickHandler(null);
});
</script>

<template>
  <div class="safe-top fixed inset-0 flex flex-col overflow-hidden bg-background-total-theme text-text-color">
    <WebUpdateBanner />
    <AppDownloadBanner />
    <!-- Registration stepper overlay — shows progress during blockchain registration -->
    <RegistrationStepper
      v-if="authStore.registrationPending || authStore.registrationPhase === 'done' || authStore.registrationUsernameError || authStore.registrationErrorMessage"
      :phase="authStore.registrationPhase"
      :error-message="retryError"
      :error-type="registrationErrorType"
      :poll-attempt="authStore.registrationPollAttempt"
      :reg-address="authStore.address"
      :show-cancel="authStore.canCancelRegistration"
      @back-to-name="handleRetryUsername"
      @retry="handleRetryRegistration"
      @cancel="handleCancelRegistration"
    />
    <TitleBar v-if="isElectron" />
    <!-- In the flow, not floating: pushes the screen down instead of covering
         chat headers. Voice playback outlives the chat it started in. -->
    <VoicePlayerBar v-if="authStore.isAuthenticated" />
    <div class="relative min-h-0 flex-1 overflow-hidden">
      <transition :name="isMobile ? '' : 'fade'" mode="out-in">
        <router-view class="h-full" />
      </transition>
    </div>
    <Toast :message="toastMessage" :type="toastType" :show="toastShow" />
    <IncomingCallModal />
    <CallWindow />
    <CallStatusBar />
    <CallFeedbackHost />
    <BugReportModal />
    <PermissionDeniedModal />
    <QuickSearchModal
      v-if="showQuickSearch"
      @close="showQuickSearch = false"
      @select-room="showQuickSearch = false"
    />
    <JoinRoomPreviewModal
      :show="pendingJoinRoomId !== null"
      :room-id="pendingJoinRoomId ?? ''"
      @join="confirmJoinRoom"
      @cancel="cancelJoinRoom"
    />
    <BugReportStatusSheet
      v-if="authStore.address"
      :show="bugStatusSheetOpen"
      :address="authStore.address"
      mode="manage"
      @close="handleBugStatusSheetClose"
    />
    <ProxyLocalOfferDialog />
    <QrConnectHost v-if="qrConnect.isOpen" />
    <AppLockLayer v-if="hasPin">
      <template #top><LockedTitleBar v-if="isElectron" /></template>
    </AppLockLayer>
  </div>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
