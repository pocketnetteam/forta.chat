<script setup lang="ts">
import { useThemeStore, Theme } from "@/entities/theme";
import {
  ACCENT_COLORS,
  DENSITY_MAP,
  BUBBLE_RADIUS_MAP,
  DEFAULT_QUICK_REACTIONS,
} from "@/entities/theme/model/stores";
import type {
  FontSize,
  MessageDensity,
  BubbleCorners,
} from "@/entities/theme/model/types";
import { SettingsSection } from "@/shared/ui/settings-section";
import { Toggle } from "@/shared/ui/toggle";
import Modal from "@/shared/ui/modal/Modal.vue";
import EmojiPicker from "@/features/messaging/ui/EmojiPicker.vue";
import { UserEditForm, CallProvidersSection } from "@/features/user-management";
import { DeleteAccountButton } from "@/features/auth";
import { HiddenChatsSection } from "@/features/hidden-chats";
import { StorageSettings, NotificationSettings, TorSettingsSection, DesktopSettingsSection, LocalAiSettingsSection } from "@/features/settings";
import { useLiveQuery, isChatDbReady, getChatDb } from "@/shared/lib/local-db";
import type { TelemetrySnapshot } from "@/shared/lib/telemetry";
import { isNative, isAndroid } from "@/shared/lib/platform";
import { App } from "@capacitor/app";
import { useSidebarTab } from "../model/use-sidebar-tab";
import type { SettingsSubView } from "../model/use-sidebar-tab";

const { settingsSubView, closeSettingsContent } = useSidebarTab();
/** Brings the cryptography along: loaded when the page is opened. */
const PinSettings = defineAsyncComponent(async () => (await import("@/features/app-lock")).PinSettings);

// ─── About section logic ───

const appVersion = ref("");
const aboutLoading = ref(true);

onMounted(async () => {
  if (isNative) {
    try {
      const info = await App.getInfo();
      appVersion.value = info.version;
    } catch {
      appVersion.value = "";
    }
  }
  aboutLoading.value = false;
});

const telemetryQuery = isNative
  ? useLiveQuery(
      () => isChatDbReady() ? getChatDb().db.syncState.get('device_telemetry') : undefined,
      undefined,
      undefined,
    )
  : null;

const parsedTelemetry = computed<TelemetrySnapshot | null>(() => {
  const entry = telemetryQuery?.data.value;
  if (!entry || typeof entry.value !== 'string') return null;
  try {
    return JSON.parse(entry.value) as TelemetrySnapshot;
  } catch {
    return null;
  }
});

// ─── Appearance logic (only active when view === 'appearance') ───

const themeStore = useThemeStore();

const { t } = useI18n();

const showCustomAccent = ref(false);
const customHex = ref(themeStore.accentColor);
const isValidHex = (h: string) => /^#[0-9A-Fa-f]{6}$/.test(h);
const applyCustomAccent = () => {
  if (isValidHex(customHex.value)) {
    themeStore.setAccentColor(customHex.value);
    showCustomAccent.value = false;
  }
};

const SOLID_COLORS = [
  { name: "Slate", value: "#64748b" },
  { name: "Stone", value: "#78716c" },
  { name: "Sage", value: "#6b8f71" },
  { name: "Sky", value: "#7dd3fc" },
  { name: "Lavender", value: "#c4b5fd" },
  { name: "Peach", value: "#fda4af" },
  { name: "Sand", value: "#d6d3d1" },
  { name: "Night", value: "#1e293b" },
];

const GRADIENTS = [
  { name: "Ocean", value: "linear-gradient(135deg, #667eea 0%, #764ba2 100%)" },
  { name: "Sunset", value: "linear-gradient(135deg, #f093fb 0%, #f5576c 100%)" },
  { name: "Forest", value: "linear-gradient(135deg, #11998e 0%, #38ef7d 100%)" },
  { name: "Dusk", value: "linear-gradient(135deg, #2c3e50 0%, #4ca1af 100%)" },
];

const showCustomWallpaper = ref(false);
const customWallpaperHex = ref("#1e293b");
const applyCustomWallpaper = () => {
  if (isValidHex(customWallpaperHex.value)) {
    themeStore.setChatWallpaper(customWallpaperHex.value);
    showCustomWallpaper.value = false;
  }
};

const FONT_SIZES: { label: string; value: FontSize }[] = [
  { label: "S", value: "small" },
  { label: "M", value: "default" },
  { label: "L", value: "large" },
  { label: "XL", value: "xlarge" },
];

const DENSITIES = computed(() => [
  { label: t("appearance.compact"), value: "compact" as MessageDensity },
  { label: t("appearance.default"), value: "default" as MessageDensity },
  { label: t("appearance.comfortable"), value: "comfortable" as MessageDensity },
]);

const CORNERS = computed(() => [
  { label: t("appearance.sharp"), value: "sharp" as BubbleCorners },
  { label: t("appearance.default"), value: "default" as BubbleCorners },
  { label: t("appearance.round"), value: "round" as BubbleCorners },
]);

const editingQuickReactions = ref(false);
const editingSlotIndex = ref(-1);
const quickReactionPicker = ref({ show: false, x: 0, y: 0 });

const startEditQuickReaction = (index: number, event: MouseEvent) => {
  editingSlotIndex.value = index;
  const btn = (event.currentTarget as HTMLElement).getBoundingClientRect();
  quickReactionPicker.value = { show: true, x: btn.left, y: btn.bottom + 4 };
};

const handleQuickReactionSelect = (emoji: string) => {
  const updated = [...themeStore.quickReactions];
  updated[editingSlotIndex.value] = emoji;
  themeStore.setQuickReactions(updated);
  quickReactionPicker.value.show = false;
};

const resetQuickReactions = () => {
  themeStore.setQuickReactions([...DEFAULT_QUICK_REACTIONS]);
  editingQuickReactions.value = false;
};

const showResetModal = ref(false);
const confirmReset = () => {
  themeStore.resetToDefaults();
  showResetModal.value = false;
};

const previewBubbleRadius = computed(() => BUBBLE_RADIUS_MAP[themeStore.bubbleCorners].main);
const previewBubbleRadiusSmall = computed(() => BUBBLE_RADIUS_MAP[themeStore.bubbleCorners].small);
const previewSpacing = computed(() => DENSITY_MAP[themeStore.messageDensity]);

const title = computed(() => {
  switch (settingsSubView.value) {
    case "profile": return t("settings.editProfile");
    case "appearance": return t("settings.appearance");
    case "callMethods": return t("settings.callProviders.title");
    case "notifications": return t("settings.notifications");
    case "pin": return t("settings.pin");
    case "storage": return t("settings.storage");
    case "networking": return t("tor.networking");
    case "desktop": return t("desktopSettings.title");
    case "localAi": return t("ai.settingsTitle");
    case "about": return t("settings.about");
    default: return "";
  }
});
</script>

<template>
  <div class="flex h-full flex-col bg-background-total-theme">
    <!-- Header with back button -->
    <div class="flex items-center gap-3 border-b border-neutral-grad-0 px-4 py-3">
      <button
        class="flex h-9 w-9 items-center justify-center rounded-full text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0"
        @click="closeSettingsContent"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 12H5" /><path d="M12 19l-7-7 7-7" />
        </svg>
      </button>
      <h1 class="text-lg font-bold text-text-color">{{ title }}</h1>
    </div>

    <!-- ════════ Profile edit ════════ -->
    <div v-if="settingsSubView === 'profile'" class="safe-bottom flex-1 overflow-y-auto">
      <div class="mx-auto max-w-2xl p-6">
        <UserEditForm />
        <div class="mt-6 border-t border-neutral-grad-0 pt-4">
          <DeleteAccountButton />
        </div>
      </div>
    </div>

    <!-- ════════ Video call methods (WEE-57) ════════ -->
    <div v-else-if="settingsSubView === 'callMethods'" class="flex-1 overflow-y-auto pb-safe">
      <div class="mx-auto max-w-2xl p-6">
        <CallProvidersSection />
      </div>
    </div>

    <!-- ════════ Appearance ════════ -->
    <div v-else-if="settingsSubView === 'appearance'" class="flex-1 overflow-y-auto pb-safe">
      <!-- Live Chat Preview (sticky) -->
      <div class="sticky top-0 z-10 border-b border-neutral-grad-0 bg-background-total-theme p-4">
        <div
          class="overflow-hidden rounded-xl border border-neutral-grad-0"
          :style="{ background: themeStore.chatWallpaper || undefined }"
        >
          <div class="flex items-center gap-2 border-b border-neutral-grad-0 bg-background-total-theme px-3 py-2">
            <div class="flex h-7 w-7 items-center justify-center rounded-full bg-color-bg-ac/20">
              <span class="text-xs font-bold text-color-bg-ac">A</span>
            </div>
            <div>
              <div class="text-sm font-medium text-text-color">Alice</div>
              <div class="text-[10px] text-text-on-main-bg-color">chat</div>
            </div>
          </div>
          <div class="flex flex-col p-3" :style="{ gap: previewSpacing }">
            <div class="flex justify-start">
              <div
                v-if="themeStore.showAvatarsInChat"
                class="mr-1.5 mt-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-color-bg-ac/20"
              >
                <span class="text-[9px] font-bold text-color-bg-ac">A</span>
              </div>
              <div
                class="max-w-[70%] bg-chat-bubble-other px-3 py-1.5 text-text-color"
                :style="{
                  fontSize: 'var(--font-size-base)',
                  borderRadius: previewBubbleRadius,
                  borderBottomLeftRadius: previewBubbleRadiusSmall,
                }"
              >
                Hey! How are you doing? 🎉
                <span v-if="themeStore.showTimestamps" class="ml-1 inline-flex items-center text-[10px] text-text-on-main-bg-color">10:24</span>
              </div>
            </div>
            <div class="flex justify-end">
              <div
                class="max-w-[70%] bg-chat-bubble-own px-3 py-1.5 text-text-on-bg-ac-color"
                :style="{
                  fontSize: 'var(--font-size-base)',
                  borderRadius: previewBubbleRadius,
                  borderBottomRightRadius: previewBubbleRadiusSmall,
                }"
              >
                I'm great, thanks!
                <span v-if="themeStore.showTimestamps" class="ml-1 inline-flex items-center text-[10px] text-white/60">10:25 ✓✓</span>
              </div>
            </div>
            <div class="flex justify-start">
              <div v-if="themeStore.showAvatarsInChat" class="mr-1.5 w-6 shrink-0" />
              <div
                class="max-w-[70%] bg-chat-bubble-other px-3 py-1.5 text-text-color"
                :style="{
                  fontSize: 'var(--font-size-base)',
                  borderRadius: previewBubbleRadius,
                }"
              >
                <div class="mb-1 flex items-start gap-1.5 rounded-lg bg-black/5 px-2 py-1">
                  <div class="w-0.5 shrink-0 self-stretch rounded-full bg-color-bg-ac" />
                  <div class="min-w-0">
                    <div class="text-[10px] font-medium text-color-bg-ac">You</div>
                    <div class="truncate text-[10px] opacity-70">I'm great, thanks!</div>
                  </div>
                </div>
                Let's meet up! 🎬
                <span v-if="themeStore.showTimestamps" class="ml-1 inline-flex items-center text-[10px] text-text-on-main-bg-color">10:26</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Settings sections -->
      <div class="space-y-6 p-4">
        <!-- Theme -->
        <SettingsSection :title="t('appearance.theme')">
          <div class="flex gap-3">
            <button
              class="flex flex-1 flex-col items-center gap-2 rounded-xl border-2 p-3 transition-all"
              :class="!themeStore.isDarkMode ? 'border-color-bg-ac bg-color-bg-ac/5' : 'border-neutral-grad-0 hover:border-neutral-grad-2'"
              @click="themeStore.setTheme(Theme.light)"
            >
              <div class="flex h-10 w-10 items-center justify-center rounded-full bg-white shadow">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2">
                  <circle cx="12" cy="12" r="5" />
                  <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
                  <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
                  <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
                </svg>
              </div>
              <span class="text-sm font-medium text-text-color">{{ t("appearance.light") }}</span>
            </button>
            <button
              class="flex flex-1 flex-col items-center gap-2 rounded-xl border-2 p-3 transition-all"
              :class="themeStore.isDarkMode ? 'border-color-bg-ac bg-color-bg-ac/5' : 'border-neutral-grad-0 hover:border-neutral-grad-2'"
              @click="themeStore.setTheme(Theme.dark)"
            >
              <div class="flex h-10 w-10 items-center justify-center rounded-full bg-gray-800 shadow">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#A78BFA" stroke-width="2">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </svg>
              </div>
              <span class="text-sm font-medium text-text-color">{{ t("appearance.dark") }}</span>
            </button>
          </div>
        </SettingsSection>

        <!-- Accent Color -->
        <SettingsSection :title="t('appearance.accentColor')">
          <div class="flex flex-wrap gap-3">
            <button
              v-for="color in ACCENT_COLORS"
              :key="color.value"
              class="flex flex-col items-center gap-1.5"
              @click="themeStore.setAccentColor(color.value)"
            >
              <div
                class="flex h-10 w-10 items-center justify-center rounded-full border-2 transition-all"
                :class="themeStore.accentColor === color.value ? 'border-text-color scale-110' : 'border-transparent'"
                :style="{ backgroundColor: color.value }"
              >
                <svg v-if="themeStore.accentColor === color.value" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3"><polyline points="20 6 9 17 4 12" /></svg>
              </div>
              <span class="text-[11px] text-text-on-main-bg-color">{{ color.name }}</span>
            </button>
            <button class="flex flex-col items-center gap-1.5" @click="showCustomAccent = true; customHex = themeStore.accentColor">
              <div
                class="flex h-10 w-10 items-center justify-center rounded-full border-2 transition-all"
                :class="!ACCENT_COLORS.some(c => c.value === themeStore.accentColor) ? 'border-text-color scale-110' : 'border-neutral-grad-0'"
                :style="!ACCENT_COLORS.some(c => c.value === themeStore.accentColor) ? { backgroundColor: themeStore.accentColor } : {}"
              >
                <svg v-if="ACCENT_COLORS.some(c => c.value === themeStore.accentColor)" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3"><polyline points="20 6 9 17 4 12" /></svg>
              </div>
              <span class="text-[11px] text-text-on-main-bg-color">{{ t("appearance.custom") }}</span>
            </button>
          </div>
          <div v-if="showCustomAccent" class="mt-3 flex items-center gap-2">
            <div class="h-8 w-8 shrink-0 rounded-full border border-neutral-grad-0" :style="{ backgroundColor: isValidHex(customHex) ? customHex : '#ccc' }" />
            <input autocomplete="off" v-model="customHex" type="text" maxlength="7" placeholder="#3B82F6" class="h-9 flex-1 rounded-lg border border-neutral-grad-0 bg-background-secondary-theme px-3 text-sm text-text-color outline-none focus:border-color-bg-ac" />
            <button class="h-9 rounded-lg bg-color-bg-ac px-4 text-sm font-medium text-text-on-bg-ac-color transition-colors disabled:opacity-50" :disabled="!isValidHex(customHex)" @click="applyCustomAccent">{{ t("appearance.apply") }}</button>
            <button class="h-9 rounded-lg px-3 text-sm text-text-on-main-bg-color hover:bg-neutral-grad-0" @click="showCustomAccent = false">{{ t("appearance.cancel") }}</button>
          </div>
        </SettingsSection>

        <!-- Chat Background -->
        <SettingsSection :title="t('appearance.chatBackground')" :description="t('appearance.chatBackgroundDesc')">
          <div class="flex flex-wrap gap-2">
            <button
              class="flex h-10 w-10 items-center justify-center rounded-lg border-2 transition-all"
              :class="!themeStore.chatWallpaper ? 'border-color-bg-ac' : 'border-neutral-grad-0'"
              @click="themeStore.setChatWallpaper('')"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><circle cx="12" cy="12" r="10" /><line x1="4.93" y1="4.93" x2="19.07" y2="19.07" /></svg>
            </button>
            <button
              v-for="color in SOLID_COLORS"
              :key="color.value"
              class="h-10 w-10 rounded-lg border-2 transition-all"
              :class="themeStore.chatWallpaper === color.value ? 'border-color-bg-ac scale-110' : 'border-transparent'"
              :style="{ backgroundColor: color.value }"
              :title="color.name"
              @click="themeStore.setChatWallpaper(color.value)"
            />
            <button
              class="flex h-10 w-10 items-center justify-center rounded-lg border-2 transition-all"
              :class="showCustomWallpaper ? 'border-color-bg-ac' : 'border-neutral-grad-0'"
              @click="showCustomWallpaper = !showCustomWallpaper"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
            </button>
          </div>
          <div class="mt-2 flex flex-wrap gap-2">
            <button
              v-for="grad in GRADIENTS"
              :key="grad.value"
              class="h-10 w-16 rounded-lg border-2 transition-all"
              :class="themeStore.chatWallpaper === grad.value ? 'border-color-bg-ac scale-105' : 'border-transparent'"
              :style="{ background: grad.value }"
              :title="grad.name"
              @click="themeStore.setChatWallpaper(grad.value)"
            />
          </div>
          <div v-if="showCustomWallpaper" class="mt-2 flex items-center gap-2">
            <div class="h-8 w-8 shrink-0 rounded-lg border border-neutral-grad-0" :style="{ backgroundColor: isValidHex(customWallpaperHex) ? customWallpaperHex : '#ccc' }" />
            <input autocomplete="off" v-model="customWallpaperHex" type="text" maxlength="7" placeholder="#1e293b" class="h-9 flex-1 rounded-lg border border-neutral-grad-0 bg-background-secondary-theme px-3 text-sm text-text-color outline-none focus:border-color-bg-ac" />
            <button class="h-9 rounded-lg bg-color-bg-ac px-4 text-sm font-medium text-text-on-bg-ac-color transition-colors disabled:opacity-50" :disabled="!isValidHex(customWallpaperHex)" @click="applyCustomWallpaper">{{ t("appearance.apply") }}</button>
          </div>
        </SettingsSection>

        <!-- Font Size -->
        <SettingsSection :title="t('appearance.fontSize')">
          <div class="flex rounded-lg bg-background-secondary-theme p-1">
            <button
              v-for="fs in FONT_SIZES"
              :key="fs.value"
              class="flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all"
              :class="themeStore.fontSize === fs.value ? 'bg-color-bg-ac text-text-on-bg-ac-color shadow-sm' : 'text-text-on-main-bg-color hover:text-text-color'"
              @click="themeStore.setFontSize(fs.value)"
            >{{ fs.label }}</button>
          </div>
          <p class="mt-1 text-text-on-main-bg-color" :style="{ fontSize: 'var(--font-size-base)' }">{{ t("appearance.fontSizePreview") }}</p>
        </SettingsSection>

        <!-- Message Density -->
        <SettingsSection :title="t('appearance.messageDensity')" :description="t('appearance.messageDensityDesc')">
          <div class="flex rounded-lg bg-background-secondary-theme p-1">
            <button
              v-for="d in DENSITIES"
              :key="d.value"
              class="flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all"
              :class="themeStore.messageDensity === d.value ? 'bg-color-bg-ac text-text-on-bg-ac-color shadow-sm' : 'text-text-on-main-bg-color hover:text-text-color'"
              @click="themeStore.setMessageDensity(d.value)"
            >{{ d.label }}</button>
          </div>
        </SettingsSection>

        <!-- Bubble Corners -->
        <SettingsSection :title="t('appearance.bubbleCorners')">
          <div class="flex rounded-lg bg-background-secondary-theme p-1">
            <button
              v-for="c in CORNERS"
              :key="c.value"
              class="flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all"
              :class="themeStore.bubbleCorners === c.value ? 'bg-color-bg-ac text-text-on-bg-ac-color shadow-sm' : 'text-text-on-main-bg-color hover:text-text-color'"
              @click="themeStore.setBubbleCorners(c.value)"
            >{{ c.label }}</button>
          </div>
        </SettingsSection>

        <!-- Chat Options -->
        <SettingsSection :title="t('appearance.chatOptions')">
          <div class="space-y-1">
            <div class="flex items-center justify-between rounded-lg p-3">
              <div class="flex items-center gap-3">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
                <span class="text-sm text-text-color">{{ t("appearance.showAvatars") }}</span>
              </div>
              <Toggle :model-value="themeStore.showAvatarsInChat" @update:model-value="themeStore.setShowAvatarsInChat" />
            </div>
            <div class="flex items-center justify-between rounded-lg p-3">
              <div class="flex items-center gap-3">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
                <span class="text-sm text-text-color">{{ t("appearance.showTimestamps") }}</span>
              </div>
              <Toggle :model-value="themeStore.showTimestamps" @update:model-value="themeStore.setShowTimestamps" />
            </div>
            <div class="flex items-center justify-between rounded-lg p-3">
              <div class="flex items-center gap-3">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /></svg>
                <span class="text-sm text-text-color">{{ t("appearance.groupMessages") }}</span>
              </div>
              <Toggle :model-value="themeStore.messageGrouping" @update:model-value="themeStore.setMessageGrouping" />
            </div>
            <div class="flex items-center justify-between rounded-lg p-3">
              <div class="flex items-center gap-3">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" /></svg>
                <span class="text-sm text-text-color">{{ t("appearance.enableAnimations") }}</span>
              </div>
              <Toggle :model-value="themeStore.animationsEnabled" @update:model-value="themeStore.setAnimationsEnabled" />
            </div>
            <div class="flex items-center justify-between rounded-lg p-3">
              <div class="flex items-center gap-3">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-on-main-bg-color"><circle cx="12" cy="12" r="10" /><path d="M8 14s1.5 2 4 2 4-2 4-2" /><line x1="9" y1="9" x2="9.01" y2="9" /><line x1="15" y1="9" x2="15.01" y2="9" /></svg>
                <span class="text-sm text-text-color">{{ t("appearance.animatedReactions") }}</span>
              </div>
              <Toggle :model-value="themeStore.animatedReactions" @update:model-value="themeStore.setAnimatedReactions" />
            </div>
          </div>
        </SettingsSection>

        <!-- Quick Reactions -->
        <SettingsSection :title="t('appearance.quickReactions')" :description="t('appearance.quickReactionsDesc')">
          <div class="flex items-center gap-2">
            <div class="flex gap-1.5">
              <button
                v-for="(emoji, i) in themeStore.quickReactions"
                :key="i"
                class="flex h-10 w-10 items-center justify-center rounded-lg text-xl transition-all"
                :class="editingQuickReactions ? 'border-2 border-dashed border-color-bg-ac/40 hover:border-color-bg-ac hover:bg-color-bg-ac/5' : 'border border-neutral-grad-0'"
                @click="editingQuickReactions ? startEditQuickReaction(i, $event) : undefined"
              >{{ emoji }}</button>
            </div>
            <button v-if="!editingQuickReactions" class="ml-auto rounded-lg px-3 py-1.5 text-sm font-medium text-color-bg-ac transition-colors hover:bg-color-bg-ac/5" @click="editingQuickReactions = true">{{ t("appearance.edit") }}</button>
            <div v-else class="ml-auto flex gap-2">
              <button class="rounded-lg px-3 py-1.5 text-xs text-text-on-main-bg-color transition-colors hover:bg-neutral-grad-0" @click="resetQuickReactions">{{ t("appearance.reset") }}</button>
              <button class="rounded-lg bg-color-bg-ac px-3 py-1.5 text-xs font-medium text-text-on-bg-ac-color transition-colors" @click="editingQuickReactions = false">{{ t("appearance.done") }}</button>
            </div>
          </div>
          <p v-if="editingQuickReactions" class="mt-1.5 text-xs text-text-on-main-bg-color">{{ t("appearance.tapToReplace") }}</p>
        </SettingsSection>

        <EmojiPicker
          :show="quickReactionPicker.show"
          :x="quickReactionPicker.x"
          :y="quickReactionPicker.y"
          mode="reaction"
          @close="quickReactionPicker.show = false"
          @select="handleQuickReactionSelect"
        />

        <!-- Reset to Defaults -->
        <div class="pb-8">
          <button
            class="w-full rounded-lg border border-color-bad/30 px-4 py-3 text-sm font-medium text-color-bad transition-colors hover:bg-color-bad/5"
            @click="showResetModal = true"
          >{{ t("appearance.resetToDefaults") }}</button>
        </div>
      </div>

      <Modal :show="showResetModal" @close="showResetModal = false">
        <div class="p-5">
          <h3 class="mb-2 text-base font-semibold text-text-color">{{ t("appearance.resetAppearance") }}</h3>
          <p class="mb-4 text-sm text-text-on-main-bg-color">{{ t("appearance.resetConfirm") }}</p>
          <div class="flex gap-2">
            <button class="flex-1 rounded-lg bg-color-bad px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-color-bad/90" @click="confirmReset">{{ t("appearance.reset") }}</button>
            <button class="flex-1 rounded-lg bg-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-2" @click="showResetModal = false">{{ t("appearance.cancel") }}</button>
          </div>
        </div>
      </Modal>
    </div>

    <!-- ════════ Notifications (WEE-75) ════════ -->
    <div v-else-if="settingsSubView === 'notifications'" class="flex-1 overflow-y-auto">
      <NotificationSettings />
    </div>

    <!-- ════════ PIN lock ════════ -->
    <div v-else-if="settingsSubView === 'pin'" class="flex-1 overflow-y-auto pb-safe">
      <PinSettings><HiddenChatsSection /></PinSettings>
    </div>

    <!-- ════════ Storage ════════ -->
    <div v-else-if="settingsSubView === 'storage'" class="flex-1 overflow-y-auto">
      <StorageSettings />
    </div>

    <!-- ════════ Networking / Tor ════════ -->
    <div v-else-if="settingsSubView === 'networking'" class="flex-1 overflow-y-auto">
      <TorSettingsSection />
    </div>

    <!-- ════════ Desktop (Electron) ════════ -->
    <div v-else-if="settingsSubView === 'desktop'" class="flex-1 overflow-y-auto">
      <DesktopSettingsSection />
    </div>

    <!-- ════════ Local AI (roadmap Phase 6) ════════ -->
    <div v-else-if="settingsSubView === 'localAi'" class="flex-1 overflow-y-auto pb-safe">
      <LocalAiSettingsSection />
    </div>

    <!-- ════════ About ════════ -->
    <div v-else-if="settingsSubView === 'about'" class="flex-1 overflow-y-auto pb-safe">
      <div class="p-4">
        <!-- App logo & name -->
        <div class="flex flex-col items-center pb-6 pt-4">
          <div class="flex h-20 w-20 items-center justify-center rounded-2xl bg-color-bg-ac/10">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="text-color-bg-ac">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </div>
          <h2 class="mt-3 text-lg font-semibold text-text-color">Forta Chat</h2>
          <p v-if="appVersion" class="mt-0.5 text-sm text-text-on-main-bg-color">v{{ appVersion }}</p>
        </div>

        <!-- Loading skeleton -->
        <template v-if="aboutLoading && isNative">
          <div class="space-y-3">
            <div v-for="i in 5" :key="i" class="flex items-center justify-between rounded-lg bg-background-secondary-theme px-4 py-3">
              <div class="h-4 w-24 animate-pulse rounded bg-neutral-grad-0" />
              <div class="h-4 w-20 animate-pulse rounded bg-neutral-grad-0" />
            </div>
          </div>
        </template>

        <!-- Device info (native only) -->
        <template v-else-if="isNative">
          <div class="space-y-0.5 rounded-xl bg-background-secondary-theme">
            <div class="flex items-center justify-between px-4 py-3">
              <span class="text-sm text-text-on-main-bg-color">{{ t("about.version") }}</span>
              <span class="font-mono text-sm font-medium text-text-color">{{ appVersion || t("about.unavailable") }}</span>
            </div>
            <div class="mx-4 border-t border-neutral-grad-0" />

            <template v-if="parsedTelemetry">
              <div class="flex items-center justify-between px-4 py-3">
                <span class="text-sm text-text-on-main-bg-color">{{ t("about.webviewVersion") }}</span>
                <span class="font-mono text-sm font-medium text-text-color">{{ parsedTelemetry.webViewVersion ?? t("about.unavailable") }}</span>
              </div>
              <div class="mx-4 border-t border-neutral-grad-0" />

              <div class="flex items-center justify-between px-4 py-3">
                <span class="text-sm text-text-on-main-bg-color">{{ t("about.androidVersion") }}</span>
                <span class="text-sm font-medium text-text-color">{{ parsedTelemetry.androidVersion ?? t("about.unavailable") }}</span>
              </div>
              <div class="mx-4 border-t border-neutral-grad-0" />

              <div class="flex items-center justify-between px-4 py-3">
                <span class="text-sm text-text-on-main-bg-color">{{ t("about.androidSdk") }}</span>
                <span class="text-sm font-medium text-text-color">{{ parsedTelemetry.androidSdk ?? t("about.unavailable") }}</span>
              </div>
              <div class="mx-4 border-t border-neutral-grad-0" />

              <div class="flex items-center justify-between px-4 py-3">
                <span class="text-sm text-text-on-main-bg-color">{{ t("about.device") }}</span>
                <span class="text-sm font-medium text-text-color">{{ parsedTelemetry.deviceManufacturer }} {{ parsedTelemetry.deviceModel }}</span>
              </div>
              <div class="mx-4 border-t border-neutral-grad-0" />

              <div class="flex items-center justify-between px-4 py-3">
                <span class="text-sm text-text-on-main-bg-color">{{ t("about.screen") }}</span>
                <span class="font-mono text-sm font-medium text-text-color">{{ parsedTelemetry.screenWidth }}×{{ parsedTelemetry.screenHeight }} @{{ parsedTelemetry.screenDpr }}x</span>
              </div>
            </template>

            <!-- Telemetry not yet available -->
            <template v-else>
              <div v-for="i in 5" :key="i">
                <div class="flex items-center justify-between px-4 py-3">
                  <div class="h-4 w-24 animate-pulse rounded bg-neutral-grad-0" />
                  <div class="h-4 w-20 animate-pulse rounded bg-neutral-grad-0" />
                </div>
                <div v-if="i < 5" class="mx-4 border-t border-neutral-grad-0" />
              </div>
            </template>
          </div>
        </template>

        <!-- Non-native: just show version -->
        <template v-else>
          <div class="rounded-xl bg-background-secondary-theme">
            <div class="flex items-center justify-between px-4 py-3">
              <span class="text-sm text-text-on-main-bg-color">{{ t("about.platform") }}</span>
              <span class="text-sm font-medium text-text-color">Web</span>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
