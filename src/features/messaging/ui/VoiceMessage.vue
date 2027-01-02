<script setup lang="ts">
import { ref, computed, onMounted, watch } from "vue";
import type { Message } from "@/entities/chat";
import { MessageStatus } from "@/entities/chat/model/types";
import { useFileDownload, invalidateDownloadCache } from "../model/use-file-download";
import { useAudioPlayback, playbackInfoFromMessage } from "../model/use-audio-playback";
import { getChatDb } from "@/shared/lib/local-db";
import { ensureVoiceWaveform, getVoiceWaveform, waveformBars } from "../model/voice-waveform";
import { useLazyLoad } from "@/shared/lib/use-lazy-load";

interface Props {
  message: Message;
  isOwn: boolean;
}

const props = defineProps<Props>();

const { getState, download, seedLocalUrl } = useFileDownload();
const fileCacheKey = computed(() => props.message._key || props.message.id);
const fileState = computed(() => getState(fileCacheKey.value));

const playback = useAudioPlayback();

// Use _key (stable clientId) for playback tracking — id changes from clientId to eventId after send confirmation
const stableId = computed(() => props.message._key || props.message.id);
const active = computed(() => playback.isActive(stableId.value).value);
const playing = computed(() => playback.isPlaying(stableId.value).value);

// The player writes the mark (it may play this voice with no bubble mounted);
// the bubble reads Dexie once and the player's session set live.
const listenedInDb = ref(false);
const hasListened = computed(() => listenedInDb.value || playback.wasListened(props.message.id));

// For pending messages with a local blob URL, seed the download cache directly
// instead of fetching through the download pipeline.
const isPending = computed(() =>
  props.message.status === MessageStatus.sending || props.message.status === undefined,
);

const rootEl = ref<HTMLElement>();
const { isVisible: isNearScreen } = useLazyLoad(rootEl, "400px");

onMounted(async () => {
  const url = props.message.fileInfo?.url;
  if (url && isPending.value && url.startsWith("blob:")) {
    // Pending message — use the local blob URL directly, skip download pipeline
    seedLocalUrl(fileCacheKey.value, url);
  }
  try {
    listenedInDb.value = await getChatDb().listened.isListened(props.message.id);
  } catch { /* DB not ready — treat as not listened */ }
});

// The file loads when the bubble comes near the screen, as photos do: all voices
// of the window at once kept a slow line busy long after the chat had opened.
watch(isNearScreen, () => {
  const url = props.message.fileInfo?.url;
  if (url && !(isPending.value && url.startsWith("blob:"))) {
    download(props.message, undefined, { automatic: true });
  }
});

// When message transitions from pending to synced, the URL changes from blob: to http:.
// Trigger download of the server file so the player can use the decrypted version.
watch(
  () => props.message.fileInfo?.url,
  (newUrl, oldUrl) => {
    if (newUrl && newUrl !== oldUrl && !newUrl.startsWith("blob:")) {
      // Send just confirmed: the optimistic blob is about to be revoked
      // (sync-engine, ~5s after confirmMediaSent). Drop any stale cache entry
      // for this key so download() re-fetches the durable server copy instead
      // of replaying a dead blob — otherwise the sender's own voice spins
      // forever (#990) or plays silent (#986). (WEE-88)
      invalidateDownloadCache(fileCacheKey.value);
      download(props.message);
    }
  },
);

// Prefer stored metadata duration; fall back to audio element duration once loaded
const totalDuration = computed(() => {
  const meta = props.message.fileInfo?.duration;
  if (meta && meta > 0) return meta;
  if (active.value && Number.isFinite(playback.duration.value) && playback.duration.value > 0) {
    return playback.duration.value;
  }
  return 0;
});

const formatTime = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
};

const displayTime = computed(() => {
  if (!active.value) return formatTime(totalDuration.value);
  return `${formatTime(playback.currentTime.value)} / ${formatTime(totalDuration.value)}`;
});

// Stored waveform, or one decoded from the audio when the stored one is
// missing or flat — as soon as the file is downloaded, not on the first play.
const BARS = 40;
const storedWaveform = computed(() => props.message.fileInfo?.waveform);
const normalizedWaveform = computed(() =>
  waveformBars(getVoiceWaveform(stableId.value, storedWaveform.value), BARS),
);

watch(
  () => fileState.value.objectUrl,
  (url) => {
    if (url) ensureVoiceWaveform(stableId.value, storedWaveform.value, url);
  },
  { immediate: true },
);

const currentProgress = computed(() => {
  if (!active.value) return 0;
  if (totalDuration.value === 0) return 0;
  return playback.currentTime.value / totalDuration.value;
});

const playedBars = computed(() => Math.floor(currentProgress.value * BARS));

// Toggle playback — MUST be synchronous from click to .play() to preserve
// the user gesture chain on mobile WebViews. The file is preloaded near the
// screen (see above), so objectUrl should be there by the time user taps play.
// If not yet ready, we kick off the download and return — user taps again.
const handleTogglePlay = async () => {
  const playbackFailed =
    playback.state.value === "failed" &&
    playback.currentMessageId.value === stableId.value;
  // Retry path: a stuck blob (watchdog timed out, decode failed) gets a
  // fresh fetch + decrypt with cache-bust. Without this, retry hits the
  // cached objectUrl that was stuck in the first place.
  const forceRefetch = playbackFailed || !!fileState.value.error;

  if (playbackFailed) {
    playback.stop();
  }

  let url = forceRefetch ? null : fileState.value.objectUrl;

  if (!url) {
    const downloadedUrl = await download(props.message, undefined, { forceRefetch });
    if (!downloadedUrl) return;
    url = downloadedUrl;
  }

  // Synchronous call — no await between click event and .play()
  playback.togglePlay(playbackInfoFromMessage(props.message, url, totalDuration.value));
};

// Error state: download failed or playback failed
const hasError = computed(() => {
  const downloadError = fileState.value.error;
  const playbackFailed = playback.state.value === "failed" && playback.currentMessageId.value === stableId.value;
  return !!(downloadError || playbackFailed);
});

const isLoading = computed(() => fileState.value.loading);

// Drag-seek via pointer events
const isDragging = ref(false);
const waveformEl = ref<HTMLElement | null>(null);

const getRatioFromPointer = (e: PointerEvent): number => {
  if (!waveformEl.value) return 0;
  const rect = waveformEl.value.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
};

const onPointerDown = (e: PointerEvent) => {
  if (!active.value) return;
  isDragging.value = true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  playback.seekByRatio(getRatioFromPointer(e));
};

const onPointerMove = (e: PointerEvent) => {
  if (!isDragging.value) return;
  playback.seekByRatio(getRatioFromPointer(e));
};

const onPointerUp = () => {
  isDragging.value = false;
};

// Double-tap skip +/-5s
const skipIndicator = ref<"fwd" | "bwd" | null>(null);
let skipTimeout: ReturnType<typeof setTimeout> | null = null;
let lastTapTime = 0;
let lastTapX = 0;

const onDoubleTap = (e: PointerEvent) => {
  if (!active.value) return;
  const now = Date.now();
  if (now - lastTapTime < 350) {
    // Double tap detected
    if (!waveformEl.value) return;
    const rect = waveformEl.value.getBoundingClientRect();
    const mid = rect.left + rect.width / 2;
    if (lastTapX < mid && e.clientX < mid) {
      playback.skipBackward(5);
      showSkipIndicator("bwd");
    } else if (lastTapX >= mid && e.clientX >= mid) {
      playback.skipForward(5);
      showSkipIndicator("fwd");
    }
    lastTapTime = 0;
  } else {
    lastTapTime = now;
    lastTapX = e.clientX;
  }
};

const showSkipIndicator = (dir: "fwd" | "bwd") => {
  if (skipTimeout) clearTimeout(skipTimeout);
  skipIndicator.value = dir;
  skipTimeout = setTimeout(() => {
    skipIndicator.value = null;
  }, 600);
};

const handleCycleSpeed = () => {
  playback.cycleSpeed();
};
</script>

<template>
  <div ref="rootEl" class="flex items-center gap-2">
    <!-- Play/Pause button -->
    <button
      class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors"
      :class="props.isOwn ? 'bg-white/20 text-white hover:bg-white/30' : 'bg-color-bg-ac/10 text-color-bg-ac hover:bg-color-bg-ac/20'"
      @click="handleTogglePlay"
    >
      <!-- Loading spinner -->
      <div v-if="isLoading" class="contain-strict h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" />
      <!-- Error icon — retry on click -->
      <svg v-else-if="hasError" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="opacity-70">
        <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <!-- Play icon -->
      <svg v-else-if="!playing" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3" /></svg>
      <!-- Pause icon -->
      <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>
    </button>

    <!-- Waveform + progress -->
    <div
      ref="waveformEl"
      class="relative flex min-w-0 flex-1 cursor-pointer touch-none select-none flex-col gap-1"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @click="onDoubleTap"
    >
      <div class="flex h-6 items-end gap-[2px]">
        <div
          v-for="(v, i) in normalizedWaveform"
          :key="i"
          class="w-[3px] rounded-full transition-colors"
          :class="i < playedBars
            ? (props.isOwn ? 'bg-white' : 'bg-color-bg-ac')
            : (props.isOwn ? 'bg-white/30' : 'bg-color-bg-ac/30')"
          :style="{ height: `${Math.max(3, v * 24)}px` }"
        />
      </div>

      <!-- Skip indicator -->
      <Transition name="fade">
        <div
          v-if="skipIndicator"
          class="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <span
            class="rounded-full px-2 py-0.5 text-[10px] font-bold"
            :class="props.isOwn ? 'bg-white/30 text-white' : 'bg-color-bg-ac/20 text-color-bg-ac'"
          >
            {{ skipIndicator === 'fwd' ? '+5s' : '-5s' }}
          </span>
        </div>
      </Transition>

      <div class="flex items-center justify-between">
        <span class="text-[11px] tabular-nums" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          {{ displayTime }}
        </span>
        <!-- Unlistened dot -->
        <span v-if="!hasListened && !props.isOwn" class="h-2 w-2 rounded-full bg-color-bg-ac" />
      </div>
    </div>

    <!-- Speed button — only shown when active -->
    <button
      v-if="active"
      class="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-bold tabular-nums transition-colors"
      :class="props.isOwn ? 'bg-white/20 text-white hover:bg-white/30' : 'bg-color-bg-ac/10 text-color-bg-ac hover:bg-color-bg-ac/20'"
      @click="handleCycleSpeed"
    >
      {{ playback.playbackRate.value }}x
    </button>
  </div>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
