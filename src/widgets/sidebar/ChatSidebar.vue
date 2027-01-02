<script setup lang="ts">
import { ContactList, ContactSearch, FolderTabs } from "@/features/contacts";
import { ChannelList } from "@/features/channels";
import { AiChatList } from "@/features/ai-chat";
import { useChannelStore } from "@/entities/channel";
import { useAiChatStore } from "@/entities/ai-chat";
import { useLocalAiStore } from "@/entities/local-ai";
import { InviteModal } from "@/features/invite";
import { QrCodeButton } from "@/features/qr-connect";
import { useWalletStore } from "@/features/wallet";
import { useChatStore, resolveCachedRoomsAddress } from "@/entities/chat";
import { useAuthStore } from "@/entities/auth";
import { isNativePlatform, isLocalAiFeatureEnabled, logPlatformGate, isPkoinWalletEnabled } from "@/shared/lib/platform";
import { ConnectionStatusHeader } from "@/features/sync-status";
import { RoomListSkeleton } from "@/shared/ui/skeleton";
import { SelectionBar, useSelectionStore, type SelectionAction } from "@/features/selection";
import { HiddenChatsRow, chatsToHide, openHiddenFolder, requestHide, showAgain } from "@/features/hidden-chats";
import { hiddenFolderOpen, isFolderCode } from "@/shared/lib/hidden-chats";
import SwipeableTabs from "@/features/contacts/ui/SwipeableTabs.vue";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";
import BottomTabBar from "./ui/BottomTabBar.vue";
import ContactsPanel from "./ui/ContactsPanel.vue";
import HiddenChatsPanel from "./ui/HiddenChatsPanel.vue";
import HideChatsDialog from "./ui/HideChatsDialog.vue";
import SettingsPanel from "./ui/SettingsPanel.vue";
import TorShieldIndicator from "./ui/TorShieldIndicator.vue";
import WalletHeaderButton from "./ui/WalletHeaderButton.vue";
import { useSidebarTab } from "./model/use-sidebar-tab";
import type { SidebarTab } from "./model/use-sidebar-tab";
import { shouldClearSearch, shouldResetFilter } from "./model/chat-back-actions";
import { getSidebarFabMode } from "./model/sidebar-fab";
import {
  isAlwaysVisibleFilter,
  loadSidebarFilter,
  saveSidebarFilter,
  type SidebarFilter,
} from "./model/sidebar-filter-storage";

const emit = defineEmits<{ selectRoom: []; newGroup: [] }>();
const chatStore = useChatStore();
const channelStore = useChannelStore();
const aiChatStore = useAiChatStore();
const localAiStore = useLocalAiStore();
const authStore = useAuthStore();
const selectionStore = useSelectionStore();
const tabProgress = ref<number | null>(null);

useAndroidBackHandler("chat-selection", 92, () => {
  if (selectionStore.isSelectionMode) {
    selectionStore.deactivate();
    return true;
  }
  return false;
});

onMounted(async () => {
  logPlatformGate("[AI-gate]");
  chatStore.loadCachedRooms();
  // Show persisted channel list immediately, then refresh from RPC in
  // the background — same pattern chatStore already uses for rooms (WEE-24).
  // Same cached address as loadCachedRooms, so on cold boot (DB singleton not
  // up yet) channels are read in parallel with rooms and paint with them
  // instead of after Matrix connects.
  await channelStore.hydrateFromDexie(resolveCachedRoomsAddress());
  channelStore.fetchChannels(true);
});

// hydrateFromDexie() silently no-ops if the sidebar mounts before initChatDb()
// has run (cold boot). It has no internal retry, so channels would stay hidden
// until a manual fetch. matrixReady flips true only AFTER initChatDb(), so it's
// a reliable "DB is ready" signal — re-run the local-first hydration then.
watch(
  () => authStore.matrixReady,
  (ready) => {
    if (!ready) return;
    void channelStore.hydrateFromDexie();
  },
  { immediate: true },
);

const { t } = useI18n();
const { activeTab, setTab, openSettingsContent } = useSidebarTab();

const sidebarSearchQuery = ref("");
const isSidebarSearching = ref(false);

const searchPlaceholder = computed(() => {
  const isMobile = /Android|iPhone|iPad/i.test(navigator.userAgent);
  if (isMobile) return t("contactSearch.placeholderShort");
  const isMac = navigator.platform?.startsWith("Mac") || navigator.userAgent.includes("Mac");
  const shortcut = isMac ? "⌘K" : "Ctrl+K";
  return `${t("contactSearch.placeholderShort")} (${shortcut})`;
});
const restoredFilter = loadSidebarFilter();
const activeFilter = ref<SidebarFilter>(isAlwaysVisibleFilter(restoredFilter) ? restoredFilter : "all");
watch(activeFilter, saveSidebarFilter);

// Android Back inside the Chats tab cascades before the app is allowed to
// minimize (forta-bugs#877): clear an active search first, then collapse a
// non-default filter tab back to "all". Both fire only on the Chats tab —
// the sidebar-tab handler (ChatPage, prio 55) already returns to Chats from
// Contacts/Settings, so a non-default filter sits just below it (prio 54),
// with search clearing taking precedence (prio 56).
const backState = () => ({
  activeTab: activeTab.value,
  searchQuery: sidebarSearchQuery.value,
  activeFilter: activeFilter.value,
});

useAndroidBackHandler("chat-search-clear", 56, () => {
  if (!shouldClearSearch(backState())) return false;
  sidebarSearchQuery.value = "";
  return true;
});

useAndroidBackHandler("chat-filter-to-all", 54, () => {
  if (!shouldResetFilter(backState())) return false;
  activeFilter.value = "all";
  return true;
});

const bulkDeleteConfirm = ref(false);

const handleSelectionAction = (type: SelectionAction) => {
  const ids = [...selectionStore.selectedIds];
  switch (type) {
    case "read":
      ids.forEach((id) => chatStore.markRoomAsRead(id));
      selectionStore.deactivate();
      break;
    case "pin":
      ids.forEach((id) => chatStore.togglePinRoom(id));
      selectionStore.deactivate();
      break;
    case "mute":
      ids.forEach((id) => chatStore.toggleMuteRoom(id));
      selectionStore.deactivate();
      break;
    case "hide":
      requestHide(ids);
      selectionStore.deactivate();
      break;
    case "unhide":
      showAgain(ids);
      selectionStore.deactivate();
      break;
    case "delete":
      bulkDeleteConfirm.value = true;
      break;
  }
};

const confirmBulkDelete = () => {
  const ids = [...selectionStore.selectedIds];
  ids.forEach((id) => chatStore.removeRoom(id));
  selectionStore.deactivate();
  bulkDeleteConfirm.value = false;
};

// The hidden chats take the place of the list, from wherever they were opened.
const listArea = ref<HTMLElement>();
const isListShown = computed(() => !hiddenFolderOpen.value);
watch(hiddenFolderOpen, (open) => {
  if (!open) return;
  selectionStore.deactivate();
  setTab("chats");
}, { immediate: true });

// The secret code does not stay in the search field, and what comes after it needs the PIN.
watch(sidebarSearchQuery, (query) => {
  if (!isFolderCode(query)) return;
  sidebarSearchQuery.value = "";
  void openHiddenFolder();
});

const visibleTabValues = computed(() => {
  const tabs: string[] = ["all", "personal", "groups"];
  if (chatStore.inviteCount > 0) tabs.push("invites");
  if (channelStore.channels.length > 0) tabs.push("channels");
  // AI is a native-only capability (no web build of llama-cpp-capacitor) —
  // gated on a *live* Capacitor check (not the module-load `isNative`
  // snapshot), and not on whether AI chats already exist — discoverable
  // product feature, unlike channels/invites (plan §7.1).
  // `checkSupport()`/eligibility surface *inside* the tab once opened.
  if (isLocalAiFeatureEnabled && isNativePlatform()) tabs.push("ai");
  return tabs;
});

// Invites / channels tabs only appear once their data loads from Dexie, so a
// restored filter pointing at one of them is applied when the tab shows up.
// The wait is bounded: a tab that appears much later (a new invite arriving)
// must not yank the user away from where they are, nor must a tab they have
// already left by hand.
const RESTORE_FILTER_WINDOW_MS = 15_000;
let pendingRestoreFilter: SidebarFilter | null = isAlwaysVisibleFilter(restoredFilter) ? null : restoredFilter;
const restoreFilterTimer = setTimeout(() => { pendingRestoreFilter = null; }, RESTORE_FILTER_WINDOW_MS);
onBeforeUnmount(() => clearTimeout(restoreFilterTimer));
watch(
  [visibleTabValues, activeFilter],
  ([tabs, filter], prev) => {
    if (!pendingRestoreFilter) return;
    // Any filter change other than our own restore means the user moved on.
    if (prev && filter !== prev[1]) {
      pendingRestoreFilter = null;
      return;
    }
    if (tabs.includes(pendingRestoreFilter)) {
      const target = pendingRestoreFilter;
      pendingRestoreFilter = null;
      activeFilter.value = target;
    }
  },
  { immediate: true },
);

// The room-list skeleton must not hide channels that are already hydrated from
// Dexie: channels are a separate local-first pipeline and shouldn't wait on the
// Matrix room sync. Only block the whole list when there's nothing at all to
// show yet (no rooms AND no channels).
const showRoomListSkeleton = computed(
  () => chatStore.isRoomListLoading && channelStore.channels.length === 0,
);

// Sidebar tab slide direction
const sidebarTabOrder: SidebarTab[] = ["contacts", "chats", "settings"];
const tabSlideDir = ref<"left" | "right">("left");

watch(activeTab, (newVal, oldVal) => {
  tabSlideDir.value =
    sidebarTabOrder.indexOf(newVal) > sidebarTabOrder.indexOf(oldVal) ? "left" : "right";
});

// Show skeleton until rooms appear from ANY source (Dexie cache or Matrix sync).
// Three states now live in the store (isRoomListLoading / isRoomListLoadingSlow /
// isRoomListAuthoritativeEmpty): the 8s degrade watchdog switches the skeleton's
// placeholder text instead of revealing a premature "no dialogs" empty state.

// Auto-switch away from "invites" tab when no invites remain
watch(
  () => chatStore.inviteCount,
  (count) => {
    if (count === 0 && activeFilter.value === "invites") {
      activeFilter.value = "all";
    }
  },
);

// Auto-switch away from "channels" tab when no channels remain
watch(
  () => channelStore.channels.length,
  (count) => {
    if (count === 0 && activeFilter.value === "channels") {
      activeFilter.value = "all";
    }
  },
);

const handleSelectRoom = () => {
  sidebarSearchQuery.value = "";
  emit("selectRoom");
};

const handleRoomCreated = () => {
  sidebarSearchQuery.value = "";
  emit("selectRoom");
};

/** Starts a new AI chat and opens it immediately (roadmap 4.3) — writes to
 *  Dexie synchronously, never waits on the model (plan §4.1). Except: if the
 *  model isn't configured/downloaded yet, there's nothing an AI chat could
 *  do — send the user to Settings → Local AI to set it up first instead of
 *  opening an empty chat behind the inline download gate. */
const handleNewAiChat = async () => {
  // modelReady only reflects "already downloaded" once something has run
  // restoreModelIfPreviouslyDownloaded() this session (AiModelGate/Settings
  // onMounted) — if this is the very first AI-related tap this session,
  // check it here first so an already-set-up device doesn't get redirected
  // to Settings by mistake. Cheap/fast when there's nothing to restore (see
  // that function's own doc comment).
  if (!localAiStore.modelReady && authStore.address) {
    await localAiStore.restoreModelIfPreviouslyDownloaded(authStore.address).catch(() => {});
  }
  if (!localAiStore.modelReady) {
    openLocalAiSettings();
    return;
  }
  const chat = await aiChatStore.createChat();
  aiChatStore.selectChat(chat.id);
  chatStore.setActiveRoom(null);
  channelStore.clearActiveChannel();
  sidebarSearchQuery.value = "";
  emit("selectRoom");
};

/** Shared by `handleNewAiChat` above and `AiChatList`'s `@model-not-ready`
 *  (opening an existing AI chat while the model isn't ready) — same redirect
 *  either way. */
const openLocalAiSettings = () => {
  setTab("settings");
  openSettingsContent("localAi");
};

const handleSelectMessage = (payload: { roomId: string; messageId: string }) => {
  chatStore.setActiveRoom(payload.roomId);
  sidebarSearchQuery.value = "";
  emit("selectRoom");
  // Note: scrolling to message will be handled by the chat window
};

const showInviteModal = ref(false);

const sidebarFabMode = computed(() =>
  hiddenFolderOpen.value ? "none" : getSidebarFabMode({
    activeTab: activeTab.value,
    searchQuery: sidebarSearchQuery.value,
    activeFilter: activeFilter.value,
  }),
);

// Wallet in header
const walletStore = useWalletStore();
// "idle" with no balance = the first request has not started yet (it fires on
// the address watch); show it as loading so the logo spins from the first frame.
const isWalletLoading = computed(
  () => walletStore.status === "loading" || (walletStore.status === "idle" && walletStore.balance === null),
);
</script>

<template>
  <aside
    class="flex h-full flex-col border-r border-neutral-grad-0 bg-chat-sidebar"
    aria-label="Chat sidebar"
  >
    <div class="relative min-h-0 flex-1 overflow-hidden">
      <transition :name="'sidebar-slide-' + tabSlideDir" mode="out-in">
        <!-- CHATS tab -->
        <div
          v-if="activeTab === 'chats'"
          key="chats"
          class="flex h-full flex-col"
          :class="{ invisible: !isListShown }"
        >
        <!-- Header -->
        <transition name="header-swap" mode="out-in">
          <SelectionBar
            v-if="selectionStore.isSelectionMode"
            key="selection"
            :count="selectionStore.count"
            @cancel="selectionStore.deactivate()"
            @action="handleSelectionAction"
          />
          <div
            v-else
            key="header"
            class="flex h-14 shrink-0 items-center gap-1 border-b border-neutral-grad-0 px-3"
          >
            <ConnectionStatusHeader />

            <TorShieldIndicator />

            <!-- PKOIN Wallet (not shown on iOS; the wallet still runs) -->
            <WalletHeaderButton
              v-if="walletStore.isAvailable && isPkoinWalletEnabled"
              :balance="walletStore.balance"
              :is-loading="isWalletLoading"
              :has-error="walletStore.status === 'error'"
              @refresh="walletStore.refresh()"
            />

            <QrCodeButton />

            <!-- New AI chat — contextual header button, only on the AI tab
                 (roadmap 4.3). Starts a chat immediately, no modal, like
                 ChatGPT's "new chat". -->
            <button
              v-if="activeFilter === 'ai'"
              class="btn-press flex h-11 w-11 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
              :title="t('ai.newChat')"
              :aria-label="t('ai.newChat')"
              @click="handleNewAiChat"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>

            <!-- New Group — WEE-52 / forta-bugs#526, #851 (web), #167 cluster.
                 Previously a pencil glyph that users repeatedly reported as
                 unclear ("how do I create a group?"). Switched to a
                 "users + plus" icon (Lucide user-plus) that reads as
                 "add people / new group" at a glance. Tooltip and aria-label
                 already declared the action; the glyph now matches. -->
            <button
              v-else
              class="btn-press flex h-11 w-11 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
              :title="t('nav.newGroup')"
              :aria-label="t('nav.newGroup')"
              @click="emit('newGroup')"
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="8.5" cy="7" r="4" />
                <line x1="20" y1="8" x2="20" y2="14" />
                <line x1="23" y1="11" x2="17" y2="11" />
              </svg>
            </button>
          </div>
        </transition>

        <!-- Always-visible search input -->
        <div v-if="!selectionStore.isSelectionMode" class="shrink-0 px-3 pb-2 pt-2">
          <div class="relative">
            <svg class="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-on-main-bg-color" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              autocomplete="off"
              :value="sidebarSearchQuery"
              :placeholder="searchPlaceholder"
              class="w-full rounded-lg bg-chat-input-bg py-2 pl-8 pr-12 text-sm text-text-color outline-none placeholder:text-neutral-grad-2"
              @input="sidebarSearchQuery = ($event.target as HTMLInputElement).value"
            />
            <!-- Centred by flex, not translate: animate-spin's transform would
                 override -translate-y-1/2 and the spinner wobbled off-centre. -->
            <span
              v-if="isSidebarSearching && sidebarSearchQuery.trim()"
              class="pointer-events-none absolute inset-y-0 right-7 flex items-center"
              data-testid="sidebar-search-spinner"
            >
              <span class="contain-strict h-3.5 w-3.5 animate-spin rounded-full border-2 border-text-on-main-bg-color border-t-transparent" />
            </span>
            <button
              v-if="sidebarSearchQuery"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-text-on-main-bg-color hover:text-text-color"
              @click="sidebarSearchQuery = ''"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>

        <!-- Conditional: search results OR normal list -->
        <template v-if="sidebarSearchQuery.trim()">
          <ContactSearch
            :query="sidebarSearchQuery"
            class="flex-1 overflow-y-auto"
            @room-created="handleRoomCreated"
            @select-message="handleSelectMessage"
            @clear="sidebarSearchQuery = ''"
            @searching="isSidebarSearching = $event"
          />
        </template>
        <template v-else>
          <FolderTabs v-model="activeFilter" :scroll-progress="tabProgress" />
          <HiddenChatsRow :area="listArea" />
          <div ref="listArea" class="relative flex-1 overflow-hidden">
            <RoomListSkeleton
              v-if="showRoomListSkeleton"
              :first-load="true"
              :slow="chatStore.isRoomListLoadingSlow"
              :progress="chatStore.firstSyncProgress"
              @retry="chatStore.retryFirstSync()"
            />
            <SwipeableTabs
              v-else
              v-model="activeFilter"
              :tabs="visibleTabValues"
              :disabled="selectionStore.isSelectionMode"
              class="h-full"
              @scroll-progress="tabProgress = $event"
            >
              <template #all>
                <ContactList
                  filter="all"
                  :active="isListShown && activeFilter === 'all'"
                  class="h-full overflow-y-auto"
                  @select-room="handleSelectRoom"
                  @select-channel="handleSelectRoom"
                />
              </template>
              <template #personal>
                <ContactList
                  filter="personal"
                  :active="isListShown && activeFilter === 'personal'"
                  class="h-full overflow-y-auto"
                  @select-room="handleSelectRoom"
                />
              </template>
              <template #groups>
                <ContactList
                  filter="groups"
                  :active="isListShown && activeFilter === 'groups'"
                  class="h-full overflow-y-auto"
                  @select-room="handleSelectRoom"
                />
              </template>
              <template #invites>
                <ContactList
                  filter="invites"
                  :active="isListShown && activeFilter === 'invites'"
                  class="h-full overflow-y-auto"
                  @select-room="handleSelectRoom"
                />
              </template>
              <template #channels>
                <ChannelList
                  class="h-full overflow-y-auto"
                  @select-channel="handleSelectRoom"
                />
              </template>
              <template #ai>
                <AiChatList
                  class="h-full overflow-y-auto"
                  @select-chat="handleSelectRoom"
                  @model-not-ready="openLocalAiSettings"
                />
              </template>
            </SwipeableTabs>
          </div>
        </template>
      </div>

        <!-- CONTACTS tab -->
        <ContactsPanel
          v-else-if="activeTab === 'contacts'"
          key="contacts"
          class="h-full"
          @select-room="handleSelectRoom"
        />

        <!-- SETTINGS tab -->
        <SettingsPanel
          v-else
          key="settings"
          class="h-full"
        />
      </transition>
      <transition name="hidden-chats">
        <HiddenChatsPanel
          v-if="hiddenFolderOpen && activeTab === 'chats'"
          class="absolute inset-0 z-10"
          @select-room="handleSelectRoom"
          @action="handleSelectionAction"
        />
      </transition>
    </div>
    <HideChatsDialog v-if="chatsToHide" :room-ids="chatsToHide" />

    <!-- New AI chat FAB — replaces the invite banner only on the AI tab
         (forta-bugs: AI tab had no way to start a chat besides the small
         header "+"). Same action as handleNewAiChat via the header button. -->
    <button
      v-if="sidebarFabMode === 'ai-new-chat'"
      class="invite-fab hide-on-keyboard btn-press mx-2 mb-1.5 flex shrink-0 items-center justify-center gap-2.5 rounded-xl px-4 py-2.5 text-sm font-bold text-text-on-bg-ac-color shadow-lg transition-all active:scale-[0.97]"
      :title="t('ai.newChat')"
      @click="handleNewAiChat"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 5v14M5 12h14" />
      </svg>
      <span>{{ t("ai.newChat") }}</span>
    </button>

    <!-- Invite banner — hidden while a search query is active so the FAB's
         glow ring cannot visually overlap the search input or steal taps,
         and hidden on the AI tab where the "new chat" FAB above takes over. -->
    <button
      v-else-if="sidebarFabMode === 'invite'"
      class="invite-fab hide-on-keyboard btn-press mx-2 mb-1.5 flex shrink-0 items-center justify-center gap-2.5 rounded-xl px-4 py-2.5 text-sm font-bold text-text-on-bg-ac-color shadow-lg transition-all active:scale-[0.97]"
      :title="t('invite.fab')"
      @click="showInviteModal = true"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <line x1="19" y1="8" x2="19" y2="14" />
        <line x1="22" y1="11" x2="16" y2="11" />
      </svg>
      <span>{{ t("invite.fab") }}</span>
    </button>

    <!-- Bulk delete confirmation -->
    <Teleport to="body">
      <transition name="fade">
        <div
          v-if="bulkDeleteConfirm"
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          @click.self="bulkDeleteConfirm = false"
        >
          <div class="w-full max-w-xs rounded-xl bg-background-total-theme p-5 shadow-xl">
            <h3 class="mb-3 text-base font-semibold text-text-color">{{ t("selection.deleteTitle") }}</h3>
            <p class="mb-4 text-sm text-text-on-main-bg-color">
              {{ t("selection.deleteConfirm", { count: selectionStore.count }) }}
            </p>
            <div class="flex gap-2">
              <button
                class="flex-1 rounded-lg bg-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-2"
                @click="bulkDeleteConfirm = false"
              >{{ t("contactList.cancel") }}</button>
              <button
                class="flex-1 rounded-lg bg-color-bad px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-color-bad/90"
                @click="confirmBulkDelete"
              >{{ t("contactList.delete") }}</button>
            </div>
          </div>
        </div>
      </transition>
    </Teleport>

    <InviteModal :show="showInviteModal" @close="showInviteModal = false" />

    <BottomTabBar :model-value="activeTab" @update:model-value="setTab" />
  </aside>
</template>

<style scoped>
/* Header swap transition */
.header-swap-enter-active,
.header-swap-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.header-swap-enter-from { opacity: 0; transform: translateY(-8px); }
.header-swap-leave-to { opacity: 0; transform: translateY(8px); }

/* Sidebar tab slides (Contacts ↔ Chats ↔ Settings) */
.sidebar-slide-left-enter-active,
.sidebar-slide-left-leave-active,
.sidebar-slide-right-enter-active,
.sidebar-slide-right-leave-active {
  transition: transform 0.2s ease, opacity 0.15s ease;
}
.sidebar-slide-left-leave-active,
.sidebar-slide-right-leave-active {
  position: absolute;
  inset: 0;
}
.sidebar-slide-left-enter-from {
  transform: translateX(30%);
  opacity: 0;
}
.sidebar-slide-left-leave-to {
  transform: translateX(-30%);
  opacity: 0;
}
.sidebar-slide-right-enter-from {
  transform: translateX(-30%);
  opacity: 0;
}
.sidebar-slide-right-leave-to {
  transform: translateX(30%);
  opacity: 0;
}

/* The folder of hidden chats comes over the list. */
.hidden-chats-enter-active,
.hidden-chats-leave-active {
  transition: transform 0.2s ease, opacity 0.15s ease;
}
.hidden-chats-enter-from,
.hidden-chats-leave-to {
  transform: translateX(30%);
  opacity: 0;
}

/* Invite FAB — gradient + static glow. No infinite animation: a pulsing
   box-shadow is not compositable and repainted the page every frame while
   idle. z-index ensures the search input stays clickable. */
.invite-fab {
  background: linear-gradient(135deg, rgb(var(--color-bg-ac-bright)), rgb(var(--color-bg-ac-2)));
  box-shadow: 0 4px 16px rgba(var(--color-bg-ac-bright), 0.4);
  position: relative;
  z-index: 10;
}

@media (prefers-reduced-motion: reduce) {
  .hidden-chats-enter-active,
  .hidden-chats-leave-active,
  .header-swap-enter-active,
  .header-swap-leave-active,
  .sidebar-slide-left-enter-active,
  .sidebar-slide-left-leave-active,
  .sidebar-slide-right-enter-active,
  .sidebar-slide-right-leave-active {
    transition: none;
  }
}
</style>
