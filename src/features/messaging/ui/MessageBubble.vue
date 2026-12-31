<script setup lang="ts">
import type { Message } from "@/entities/chat";
import { useChatStore, MessageStatus, MessageType } from "@/entities/chat";
import { formatTime } from "@/shared/lib/format";
import { stripMentionAddresses, stripBastyonLinks } from "@/shared/lib/message-format";
import { useFileDownload } from "../model/use-file-download";
import { getMatrixClientService } from "@/entities/matrix";
import { useLazyLoad } from "@/shared/lib/use-lazy-load";
import { isMessageFailedForRetry } from "../model/message-failed-state";
import { isFileTooLargeError, MISSING_ATTACHMENT_ERROR } from "@/shared/lib/local-db/upload-error";
import { useBugReport } from "@/features/bug-report";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import { useVideoStatePreservation } from "@/shared/lib/composables/use-video-state-preservation";
import { formatVideoDuration, extractVideoFrameThumbnail } from "../model/video-thumbnail";
import {
  videoPlaybackErrorFromMediaError,
  VIDEO_LOAD_TIMEOUT_MS,
  type VideoPlaybackError,
} from "../model/video-error";
import { computeVideoAspectStyle, computeVideoBubbleWidth, resolveVideoDimensions } from "../model/video-layout";
import { useBubbleVideoJs } from "../model/use-bubble-video-js";
import VideoJsFrame from "@/shared/ui/video-js-frame/VideoJsFrame.vue";
import MessageContent from "./MessageContent.vue";
import VideoPlaceholderPattern from "./VideoPlaceholderPattern.vue";
import EncryptedMessageNotice from "./EncryptedMessageNotice.vue";
import MessageStatusIcon from "./MessageStatusIcon.vue";
import PollCard from "./PollCard.vue";
import { TransactionLinkCard } from "@/features/bastyon-link-preview";
import { isTxid } from "@/shared/lib/bastyon-link";
import CallLinkCard from "./CallLinkCard.vue";
import ReactionRow from "./ReactionRow.vue";
import VoiceMessage from "./VoiceMessage.vue";
import VideoCirclePlayer from "./VideoCirclePlayer.vue";
import MediaDownloadProgress from "./MediaDownloadProgress.vue";
import { ref, shallowRef, inject, onMounted, onBeforeUnmount } from "vue";
import { getMediaCache } from "@/shared/lib/media-cache";
import { useLongPress, useSwipeGesture } from "@/shared/lib/gestures";
import { useThemeStore } from "@/entities/theme";
import { hexDecode } from "@/shared/lib/matrix/functions";
import { countEmojiOnly, JUMBO_EMOJI_MAX } from "@/shared/lib/emoji-only";
import { getUserDisplayNameForUI } from "@/entities/chat";
import { BLANK_VIDEO_POSTER } from "@/shared/lib/video-poster";

// Responsive max image width: clamp to ~78% of viewport on small screens
const viewportW = ref(typeof window !== "undefined" ? window.innerWidth : 800);
const onResizeBubble = () => { viewportW.value = window.innerWidth; };
onMounted(() => window.addEventListener("resize", onResizeBubble));
onBeforeUnmount(() => window.removeEventListener("resize", onResizeBubble));
const imageMaxW = computed(() => Math.min(420, Math.round(viewportW.value * 0.78)));

const { t } = useI18n();
const openUserProfile = inject<((address: string) => void) | null>("openUserProfile", null);

interface Props {
  message: Message;
  isOwn: boolean;
  showAvatar: boolean;
  isGroup?: boolean;
  isFirstInGroup?: boolean;
  myAddress?: string;
}

const props = withDefaults(defineProps<Props>(), { isGroup: false, isFirstInGroup: false });

/** Encrypted message that hasn't been decrypted yet (pending/failed, or the
 *  "[encrypted]" placeholder). Rendered as a distinct notice with auto-retry +
 *  refresh button instead of leaking the literal "[encrypted]" text. */
const isUndecrypted = computed(() =>
  !props.message.deleted &&
  (props.message.decryptionStatus === "pending" ||
    props.message.decryptionStatus === "failed" ||
    props.message.content === "[encrypted]"),
);

/** Text made only of 1..6 emoji renders large with no bubble background
 *  (Telegram-style). Replies/forwards keep the bubble for their header. */
const jumboEmojiCount = computed(() => {
  const m = props.message;
  if (m.type !== MessageType.text || m.deleted || m.replyTo || m.forwardedFrom) return 0;
  const n = countEmojiOnly(m.content);
  return n <= JUMBO_EMOJI_MAX ? n : 0;
});
const jumboEmojiSizeClass = computed(() => {
  const n = jumboEmojiCount.value;
  if (n === 1) return "text-[3.5rem] leading-tight";
  if (n <= 3) return "text-[2.75rem] leading-tight";
  return "text-[2rem] leading-tight";
});

/** Tail (pointed corner) only on the last message in a group (= showAvatar) */
const tailClass = computed(() => {
  if (!props.showAvatar) return "";
  return props.isOwn ? "rounded-br-bubble-sm" : "rounded-bl-bubble-sm";
});
const emit = defineEmits<{
  reply: [message: Message];
  contextmenu: [payload: { message: Message; x: number; y: number }];
  openMedia: [message: Message];
  scrollToReply: [messageId: string];
  toggleReaction: [emoji: string, messageId: string];
  addReaction: [message: Message];
  pollVote: [messageId: string, optionId: string];
  pollEnd: [messageId: string];
  delete: [message: Message];
  forward: [message: Message];
  resize: [];
  retryMedia: [message: Message];
  retryMessage: [message: Message];
  cancelMessage: [message: Message];
  cancelUpload: [message: Message];
}>();

const handleToggleReaction = (emoji: string) => {
  emit("toggleReaction", emoji, props.message.id);
};

const handleAddReaction = () => {
  emit("addReaction", props.message);
};

/** Get display name for forwarded message */
const forwardedFromName = computed(() => {
  if (!props.message.forwardedFrom) return "";
  return props.message.forwardedFrom.senderName || chatStore.getDisplayName(props.message.forwardedFrom.senderId);
});

const longPressTriggered = ref(false);
const { onPointerdown: lpPointerdown, onPointermove, onPointerup: lpPointerup, onPointerleave: lpPointerleave } = useLongPress({
  onTrigger: (e) => {
    // Guard emission (not the timer cleanup) — re-opening the context menu
    // mid-multiselect would steal the tap (WEE-66 / #863, #924).
    if (chatStore.selectionMode) return;
    longPressTriggered.value = true;
    emit("contextmenu", { message: props.message, x: e.clientX, y: e.clientY });
  },
});
const onPointerdown = (e: PointerEvent) => {
  // In selection mode a tap toggles selection (see handleBubbleClick) — don't
  // arm long-press at all.
  if (chatStore.selectionMode) return;
  longPressTriggered.value = false;
  lpPointerdown(e);
};
// Always run cleanup so a timer armed just before selection mode flipped on
// can't survive to fire.
const onPointerup = () => { lpPointerup(); };
const onPointerleave = () => { lpPointerleave(); };

const handleRightClick = (e: MouseEvent) => {
  if (chatStore.selectionMode) return;
  // .prevent modifier already calls preventDefault
  emit("contextmenu", { message: props.message, x: e.clientX, y: e.clientY });
};

// Use direction "both" always — callbacks read live props to handle virtual scroller recycling.
// WEE-48 / forta-bugs#797: emit reply on swipes that aren't already claimed by
// the reveal-actions affordance. Previously ONLY swipe-left triggered reply, but
// peer bubbles benefit from a natural swipe-right (Telegram/WhatsApp habit) —
// haptic fired and then nothing happened, which was the dominant complaint in
// the cluster. Own bubbles keep right-swipe for delete/forward reveal (see the
// `isOwn && swipeDirection === 'right'` block in the template), so we only emit
// quote on right-swipe when the bubble is a peer's.
const triggerReply = () => emit("reply", props.message);
const { offsetX: swipeOffsetX, isSwiping, swipeDirection, onTouchstart: swipeTouchstart, onTouchmove: swipeTouchmove, onTouchend: swipeTouchend } = useSwipeGesture({
  direction: "both",
  threshold: 60,
  maxOffset: 100,
  onTriggerLeft: triggerReply,
  onTriggerRight: () => { if (!props.isOwn) triggerReply(); },
  haptic: true,
});

const swipeStyle = computed(() => {
  if (swipeOffsetX.value <= 0) return { transition: isSwiping.value ? "none" : "transform 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94)" };
  const sign = swipeDirection.value === "right" ? 1 : -1;
  return {
    transform: `translateX(${sign * swipeOffsetX.value}px)`,
    transition: isSwiping.value ? "none" : "transform 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94)",
  };
});

// Swipe-to-reply is disabled while selecting so a horizontal drag across
// bubbles toggles selection cleanly instead of firing reply gestures.
const onTouchstart = (e: TouchEvent) => { if (chatStore.selectionMode) return; swipeTouchstart(e); };
const onTouchmove = (e: TouchEvent) => { if (chatStore.selectionMode) return; swipeTouchmove(e); };
const onTouchend = () => { if (chatStore.selectionMode) return; swipeTouchend(); };

const swipeArrowOpacity = computed(() => Math.min(swipeOffsetX.value / 60, 1));

const onDeleteAction = () => { emit("delete", props.message); };
const onForwardAction = () => { emit("forward", props.message); };

const chatStore = useChatStore();
const themeStore = useThemeStore();
const isSelected = computed(() => chatStore.selectedMessageIds.has(props.message.id));

const senderDisplayResult = computed(() => {
  const raw = chatStore.getDisplayName(props.message.senderId);
  return getUserDisplayNameForUI(raw, t("common.unknownUser"));
});

/** Compute image placeholder/display styles using known dimensions */
const imagePlaceholderStyle = computed(() => {
  const fi = props.message.fileInfo;
  const w = fi?.w;
  const h = fi?.h;
  if (w && h) {
    const maxW = imageMaxW.value;
    const maxH = 460;
    const scale = Math.min(maxW / w, maxH / h, 1);
    return { width: `${Math.round(w * scale)}px`, height: `${Math.round(h * scale)}px` };
  }
  return { width: `${Math.min(256, imageMaxW.value)}px`, height: "192px" };
});

const imageStyle = computed(() => {
  const fi = props.message.fileInfo;
  const w = fi?.w;
  const h = fi?.h;
  if (w && h) {
    const maxW = imageMaxW.value;
    const maxH = 460;
    const scale = Math.min(maxW / w, maxH / h, 1);
    return { width: `${Math.round(w * scale)}px`, height: `${Math.round(h * scale)}px` };
  }
  return {};
});

/** Constrain image bubble width to match the image so caption/reply don't stretch it wider */
const imageBubbleStyle = computed(() => {
  const fi = props.message.fileInfo;
  const w = fi?.w;
  const h = fi?.h;
  if (w && h) {
    const maxW = imageMaxW.value;
    const maxH = 460;
    const scale = Math.min(maxW / w, maxH / h, 1);
    return { width: `${Math.round(w * scale)}px` };
  }
  return { width: `${Math.min(256, imageMaxW.value)}px` };
});

const handleBubbleClick = () => {
  if (chatStore.selectionMode) {
    chatStore.toggleSelection(props.message.id);
  }
};
const { getState, download, saveFile, formatSize } = useFileDownload();
// Toast cached at setup time so the async `handleFileDownload` doesn't re-enter
// the composable after an `await`. useToast() is module-state today and safe
// to re-enter, but keeping the call site at setup matches MediaViewer /
// MessageList / UserEditForm and avoids the "composable after await" Vue
// pitfall if useToast ever starts using inject() / getCurrentInstance.
const { toast: showToast } = useToast();

const time = computed(() => formatTime(new Date(props.message.timestamp)));

// Voice recordings render as the voice player; everything else with audio
// MIME falls through to the file-bubble below (forta-bugs#841 / WEE-50).
// Default to `true` for backwards compatibility with messages stored before
// the `isVoice` flag was introduced — they were always treated as voice.
const isVoiceAudio = computed(() =>
  props.message.type === MessageType.audio && (props.message.fileInfo?.isVoice ?? true),
);
const isFile = computed(() =>
  props.message.type === MessageType.file ||
  (props.message.type === MessageType.audio && !isVoiceAudio.value),
);
const hasFileInfo = computed(() => !!props.message.fileInfo);
// Must use the same cache key as download() — _key (stable clientId) when available,
// otherwise id. Without this, getState and download write to different state entries
// and images show an infinite spinner.
const fileCacheKey = computed(() => props.message._key || props.message.id);
const fileState = computed(() => getState(fileCacheKey.value));
// Same Video.js player as post videos, for video attachments.
const { isVideoJsEnabled, isVideoShellReady } = useBubbleVideoJs(
  computed(() => fileState.value.objectUrl),
  () => props.message.type === MessageType.video,
);

const inlineVideoRef = ref<HTMLVideoElement | null>(null);
useVideoStatePreservation(inlineVideoRef, fileCacheKey, { dontResumePlay: true });

// Telegram-style video bubble (WEE-32): show a generated first-frame poster
// + center play button + bottom-right duration badge instead of a bare
// `<video controls>`. Native controls only appear once the user taps play.
const isVideoPlaying = ref(false);
/** Set by the pre-load play tap; consumed on the first `canplay`. */
let shouldAutoplayVideo = false;
const videoPosterUrl = ref<string | null>(null);
const videoMetaDuration = ref<number | null>(null);
const videoNaturalDim = ref<{ w: number; h: number } | null>(null);
const lastPosterSource = ref<string | null>(null);

// Fix forta-bugs#804 (WEE-36): bubble previously used a fixed `aspect-video`
// (16:9) container, so vertical clips were squashed into a horizontal frame.
// We now lock the container's aspect-ratio to the original media size
// (upload metadata when available, otherwise the natural size reported by the
// <video> element after `loadedmetadata`).
const videoDimensions = computed(() =>
  resolveVideoDimensions(
    props.message.fileInfo
      ? { w: props.message.fileInfo.w ?? 0, h: props.message.fileInfo.h ?? 0 }
      : null,
    videoNaturalDim.value,
  ),
);
const videoAspectStyle = computed(() => computeVideoAspectStyle(videoDimensions.value));
// Videos get a bigger bubble than images: up to 97% of the chat on mobile,
// height at most 60vh, up to 640px wide on desktop (md+).
const MD_BREAKPOINT_PX = 768;
// Same conditions as the template's video-bubble branch (deleted and
// undecrypted messages render their own, narrow bubbles).
const isVideoMessage = computed(() =>
  props.message.type === MessageType.video
  && hasFileInfo.value
  && !props.message.deleted
  && !isUndecrypted.value,
);
/** Plain video (no caption / reply / forward) renders as a black card in both
 *  themes: no blue bubble edge around the frame or under the file name. */
const isVideoCardDark = computed(() =>
  !props.message.fileInfo?.caption && !props.message.replyTo && !props.message.forwardedFrom,
);
const videoBubbleStyle = computed(() => ({
  width: computeVideoBubbleWidth(videoDimensions.value, viewportW.value >= MD_BREAKPOINT_PX),
}));
// Tracks whether this component instance is still alive: the virtual scroller
// recycles bubbles aggressively, so an in-flight `extractVideoFrameThumbnail`
// can resolve after the bubble's scope is gone. Writing to a dead ref would
// leak the generated blob URL until the page reloads.
let isBubbleAlive = true;

const videoDurationSeconds = computed(() => {
  const fromMeta = props.message.fileInfo?.duration;
  if (typeof fromMeta === "number" && fromMeta > 0) return fromMeta;
  return videoMetaDuration.value ?? undefined;
});
const videoDurationText = computed(() => formatVideoDuration(videoDurationSeconds.value));

const revokePoster = () => {
  if (videoPosterUrl.value) {
    try { URL.revokeObjectURL(videoPosterUrl.value); } catch { /* ignore */ }
    videoPosterUrl.value = null;
  }
};

watch(
  () => fileState.value.objectUrl,
  async (url, prevUrl) => {
    if (url === prevUrl) return;
    if (props.message.type !== MessageType.video) return;
    revokePoster();
    lastPosterSource.value = url ?? null;
    if (!url) return;
    const source = url;
    const thumb = await extractVideoFrameThumbnail(source);
    // Bail if the bubble was recycled or unmounted before extraction finished
    // — the poster would belong to a different (or no) video.
    if (!thumb) return;
    if (!isBubbleAlive || lastPosterSource.value !== source) {
      try { URL.revokeObjectURL(thumb); } catch { /* ignore */ }
      return;
    }
    videoPosterUrl.value = thumb;
  },
  { immediate: true },
);

watch(
  () => props.message.id,
  () => {
    isVideoPlaying.value = false;
    videoMetaDuration.value = null;
    videoNaturalDim.value = null;
    // Recycled bubble: drop the stale poster + source guard so the next
    // objectUrl write triggers a fresh extraction (the `url === prevUrl`
    // short-circuit can otherwise pin us to the previous message's poster).
    revokePoster();
    lastPosterSource.value = null;
    // Drop the previous video's playback error so the next message doesn't
    // inherit a stale codec-unsupported overlay (WEE-21).
    videoPlaybackError.value = null;
    clearVideoLoadTimer();
    shouldAutoplayVideo = false;
  },
);

onBeforeUnmount(() => {
  isBubbleAlive = false;
  revokePoster();
  clearVideoLoadTimer();
});

const onInlineVideoLoadedMetadata = () => {
  // First successful frame of metadata = decoder is alive. Disarm the
  // 10s timeout so a slow `canplay` on a long video doesn't trip it.
  clearVideoLoadTimer();
  videoPlaybackError.value = null;
  const el = inlineVideoRef.value;
  if (!el) return;
  if (Number.isFinite(el.duration) && el.duration > 0) {
    videoMetaDuration.value = el.duration;
  }
  // Surface the natural pixel size so the bubble can lock the right
  // aspect-ratio even when upload metadata (`fileInfo.w/h`) is missing.
  const w = el.videoWidth;
  const h = el.videoHeight;
  if (w > 0 && h > 0) {
    videoNaturalDim.value = { w, h };
  }
};

const playInlineVideo = () => {
  const el = inlineVideoRef.value;
  if (!el) return;
  // `isVideoPlaying` is wired to the @play / @pause / @ended events on the
  // <video> element, so the overlay hides only once playback is actually
  // running. Flipping it here would briefly show native controls on a paused
  // element if play() rejects (autoplay/focus interrupt on Android WebView).
  const result = el.play();
  if (result && typeof (result as Promise<void>).catch === "function") {
    (result as Promise<void>).catch(() => { /* @pause handler resets state */ });
  }
};

// ── Video playback state machine (WEE-21) ──
// Pre-fix, a failed decrypt/decode/codec-mismatch surfaced as an eternal
// spinner or the bare Android WebView "green icon" placeholder. The state
// below routes those failures into a typed UX with a retry / download
// fallback. See `model/video-error.ts` for the MediaError → typed mapping.
const videoPlaybackError = ref<VideoPlaybackError | null>(null);
let videoLoadTimer: ReturnType<typeof setTimeout> | null = null;

const clearVideoLoadTimer = () => {
  if (videoLoadTimer !== null) {
    clearTimeout(videoLoadTimer);
    videoLoadTimer = null;
  }
};

const armVideoLoadTimer = () => {
  clearVideoLoadTimer();
  videoLoadTimer = setTimeout(() => {
    videoLoadTimer = null;
    // Only surface a timeout if the element never reached a playable state.
    // `loadedmetadata` is the earliest signal that decoding works at all;
    // once that fires we clear the timer eagerly so the deadline is moot.
    // The `videoPlaybackError === null` guard prevents the timer from
    // clobbering a more specific error (decode / codec-unsupported) that
    // arrived via `@error` between arming and the deadline — Android WebView
    // can fire synchronous errors on `el.load()` during retry, so without
    // this check the typed copy would silently revert to "timeout" 10s later.
    if (
      !isVideoPlaying.value &&
      videoMetaDuration.value === null &&
      videoPlaybackError.value === null
    ) {
      videoPlaybackError.value = "timeout";
    }
  }, VIDEO_LOAD_TIMEOUT_MS);
};

const onInlineVideoError = (event: Event) => {
  clearVideoLoadTimer();
  shouldAutoplayVideo = false;
  const target = event.target as HTMLVideoElement | null;
  videoPlaybackError.value = videoPlaybackErrorFromMediaError(target?.error?.code);
};

const onInlineVideoCanPlay = () => {
  clearVideoLoadTimer();
  videoPlaybackError.value = null;
  // The user tapped play before the file was loaded: start playback as soon
  // as it can, instead of making them tap the play overlay a second time.
  if (shouldAutoplayVideo) {
    shouldAutoplayVideo = false;
    playInlineVideo();
  }
};

const videoErrorMessage = computed(() => {
  switch (videoPlaybackError.value) {
    case "codec-unsupported":
      return t("message.videoUnsupportedFormat");
    case "decode":
    case "timeout":
    case "generic":
      return t("message.videoLoadFailed");
    default:
      return "";
  }
});

// Codec-unsupported can't be retried — the WebView genuinely lacks the
// decoder, so re-fetching the same bytes won't help. All other errors
// (decode/timeout/generic) are potentially transient, so a retry is the
// right affordance alongside the download fallback.
const videoCanRetry = computed(() => videoPlaybackError.value !== "codec-unsupported");

const retryVideoPlayback = () => {
  videoPlaybackError.value = null;
  const el = inlineVideoRef.value;
  if (el) {
    try { el.load(); } catch { /* WebView edge case — ignore */ }
  }
  if (fileState.value.objectUrl) {
    armVideoLoadTimer();
  } else {
    startVideoLoad();
  }
};

// Arm the load-deadline as soon as a fresh blob URL is wired into <video>.
// Disarming happens on `loadedmetadata` / `canplay` (success) or in
// `onInlineVideoError` (failure) — no leak even if the bubble unmounts
// mid-load, because `onBeforeUnmount` also calls `clearVideoLoadTimer`.
// The <video> mounts only once the player shell is decided (Video.js chunk
// loaded, or native fallback) — the deadline starts then, not while the chunk
// is still downloading.
watch(
  () => (isVideoShellReady.value ? fileState.value.objectUrl : null),
  (url, prevUrl) => {
    if (url === prevUrl) return;
    if (props.message.type !== MessageType.video) return;
    clearVideoLoadTimer();
    videoPlaybackError.value = null;
    if (url) armVideoLoadTimer();
  },
);

/** Telegram-style sender colors (same palette as Avatar) */
const SENDER_COLORS = ["#E17076", "#FAA774", "#A695E7", "#7BC862", "#6EC9CB", "#65AADD", "#EE7AAE"];
function hashStr(s: string) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return Math.abs(h); }
const senderColor = computed(() => SENDER_COLORS[hashStr(props.message.senderId) % SENDER_COLORS.length]);

const msgStatus = computed(() => props.message.status);
const isRead = computed(() => props.message.status === MessageStatus.read);
const isSending = computed(() => props.message.status === MessageStatus.sending);
const isUploading = computed(() =>
  props.message.status === MessageStatus.sending &&
  props.message.uploadProgress !== undefined
);
// Treat failed-status only as actual retry-worthy when the server never
// accepted the event. See `isMessageFailedForRetry` for the rationale — this
// guard suppresses the WEE-40 false-failed indicator on messages that the
// peer actually received.
const isFailed = computed(() => isMessageFailedForRetry(props.message));

/** nginx/Matrix rejected the payload — retrying the same bytes is useless. */
const isServerFileTooLarge = computed(() => isFileTooLargeError(props.message.sendError));
const isAttachmentMissing = computed(() => props.message.sendError === MISSING_ATTACHMENT_ERROR);

/** User-facing upload failure text on the media overlay (413 etc.). */
const failedUploadLabel = computed(() => {
  if (isServerFileTooLarge.value) return t("errors.send.serverFileTooLarge");
  if (isAttachmentMissing.value) return t("errors.send.attachmentMissing");
  const err = props.message.sendError;
  if (err && /^(AbortError|Media upload (stalled|timed out))/.test(err)) return t("errors.send.uploadFailed");
  if (err) return err;
  return t("errors.send.uploadFailed");
});

// Tapping the red (!) reveals why the send failed (stored on the message by
// the send pipeline). Logged too, so the error can be grabbed from devtools.
const isSendErrorShown = ref(false);
const toggleSendError = () => {
  isSendErrorShown.value = !isSendErrorShown.value;
  if (isSendErrorShown.value) {
    console.warn("[MessageBubble] send error:", {
      roomId: props.message.roomId,
      clientId: props.message._key,
      error: props.message.sendError ?? null,
    });
  }
};

const fileIcon = computed(() => {
  const type = props.message.fileInfo?.type ?? "";
  if (type.startsWith("application/pdf")) return "pdf";
  if (type.includes("zip") || type.includes("archive") || type.includes("rar")) return "zip";
  if (type.includes("word") || type.includes("document")) return "doc";
  if (type.includes("sheet") || type.includes("excel")) return "xls";
  if (type.includes("presentation") || type.includes("powerpoint")) return "ppt";
  if (type.startsWith("text/")) return "txt";
  return "file";
});

// ── Thumbnail-first + lazy-by-visibility for feed images (WEE-71) ──
// An UNENCRYPTED image renders a light server-side thumbnail directly — no
// eager full-size fetch. Full-size loads on tap, inside MediaViewer. An
// ENCRYPTED image (the common DM case) has no usable server thumbnail, so it
// still goes through the full download/decrypt path — but gated by visibility
// (download only when the bubble nears the viewport) and capped by the
// concurrency-pool inside useFileDownload.
const imageContainerRef = ref<HTMLElement>();
const { isVisible: imageInViewport } = useLazyLoad(imageContainerRef, "400px");

// Set when a server thumbnail fails to load — falls back to the full-size
// download so an unencrypted image never regresses to a broken-image state.
const thumbnailFetchFailed = ref(false);

/** True for an unencrypted image whose URL points at the homeserver — the
 *  only case where a server `/thumbnail` is meaningful. Encrypted media,
 *  optimistic `blob:`/`data:` placeholders and non-image types are excluded. */
const isUnencryptedFeedImage = computed(() => {
  const fi = props.message.fileInfo;
  if (props.message.type !== MessageType.image || !fi) return false;
  if (fi.secrets?.keys) return false;
  const u = fi.url ?? "";
  return u.startsWith("mxc://") || u.startsWith("http://") || u.startsWith("https://");
});

/** Light preview source for the feed `<img>`: a server thumbnail for mxc://
 *  media, the plain URL for already-http images, or null once it has failed. */
const feedThumbnailSrc = computed<string | null>(() => {
  if (thumbnailFetchFailed.value || !isUnencryptedFeedImage.value) return null;
  const u = props.message.fileInfo!.url;
  if (!u.startsWith("mxc://")) return u;
  try {
    return getMatrixClientService().mxcToThumbnail(u, 400, 400, "scale");
  } catch {
    return null;
  }
});

/** What the feed image actually shows: the light thumbnail when available,
 *  otherwise the decrypted/full object URL from the download pipeline. */
const feedImageSrc = computed<string | null>(
  () => feedThumbnailSrc.value ?? fileState.value.objectUrl,
);

/** Kick off the full download for an image only when there is no light
 *  preview to show: encrypted media (no usable server thumbnail) or an
 *  unencrypted image whose thumbnail URL couldn't be resolved — e.g. the
 *  Matrix client wasn't ready yet at cold start. Without this fallback such
 *  an image would be stuck on the spinner (the download is otherwise skipped
 *  for the unencrypted/thumbnail path). */
const triggerImageDownload = () => {
  if (
    props.message.type === MessageType.image &&
    props.message.fileInfo &&
    !feedThumbnailSrc.value
  ) {
    download(props.message, undefined, { automatic: true });
  }
};

// Gate the encrypted-image download on viewport visibility. `useLazyLoad`
// latches `isVisible` to true on first intersection (and stays true), so a
// recycled bubble that is already on screen re-downloads via the id-watch.
watch(imageInViewport, (visible) => {
  if (visible) triggerImageDownload();
}, { immediate: true });

// Re-download / reset preview state if the message changes (virtual scroller
// recycling reuses the same component instance for a different message).
watch(() => props.message.id, () => {
  imageDecodeFailed.value = false;
  thumbnailFetchFailed.value = false;
  imageLoaded.value = false;
  if (imageInViewport.value) triggerImageDownload();
});

/** A server thumbnail failed to load. For an unencrypted image with no
 *  full-size objectUrl yet, recover by fetching the full original instead of
 *  showing the broken-image placeholder. Otherwise it's a genuine decode
 *  failure (e.g. HEIC) — keep the existing fallback UI. */
const onFeedImageError = () => {
  if (feedThumbnailSrc.value && !fileState.value.objectUrl) {
    thumbnailFetchFailed.value = true;
    download(props.message);
    return;
  }
  imageDecodeFailed.value = true;
};

// `imageDecodeFailed` is for images the WebView refuses to decode (typically
// HEIC/HEIF from senders on other clients that didn't transcode). Without
// this guard the browser kept the broken-image glyph at the natural <img>
// intrinsic size, blowing past the bubble's max-h and producing the
// "huge blurry preview" reported in forta-bugs#757 and #743.
const imageDecodeFailed = ref(false);

// WEE-91: thumbnail-first (WEE-71) made `feedImageSrc` available the instant a
// server-thumbnail URL resolves, before the browser has fetched the image. The
// old spinner gated on `!feedImageSrc`, so it was skipped and the bare `<img>`
// rendered its `alt` (the filename, e.g. "img1.png") until `@load` fired —
// looking like a broken image. Track per-image load state and keep a
// placeholder over the `<img>` until it actually paints.
const imageLoaded = ref(false);
// Reset on src change (new message or thumbnail→full fallback) so a recycled
// bubble or a swapped source shows the placeholder again until it repaints.
watch(feedImageSrc, () => {
  imageLoaded.value = false;
});

/** The `<img>` branch is active (a source exists, no error/decode-fallback UI)
 *  but the image hasn't painted yet — show the placeholder, not the alt text. */
const showImagePlaceholder = computed(
  () =>
    !!feedImageSrc.value &&
    !imageLoaded.value &&
    !fileState.value.error &&
    !imageDecodeFailed.value,
);

const isLikelyHeic = computed(() => {
  const t = (props.message.fileInfo?.type ?? "").toLowerCase();
  const n = (props.message.fileInfo?.name ?? "").toLowerCase();
  return /heic|heif/.test(t) || /\.(heic|heif)$/.test(n);
});

// ── Image spinner watchdog (WEE-90 H3) ──
// The image placeholder shows a spinner while there is no preview and no
// error — including the neutral "not started yet" window. If the download
// stalls past the lower-level timeouts, that spinner would spin forever.
// Mirror the video watchdog (WEE-21): after a deadline with no image and no
// error, flip to the error+retry overlay so the spinner is always finite.
//
// The deadline is gated on `imageInViewport`: the encrypted-image download is
// only triggered once the bubble scrolls into view (see triggerImageDownload),
// and ChatVirtualScroller mounts every row eagerly. Arming on mount instead of
// on visibility would falsely time out off-screen images before they ever
// started downloading — so we only measure download time, not mount time.
//
// It counts from the last sign of life. On a slow line a photo takes longer, and
// the bubble called it failed, with "tap to retry", while it was still loading.
const IMAGE_LOAD_TIMEOUT_MS = 20_000;
const imageLoadTimedOut = ref(false);
let imageLoadTimer: ReturnType<typeof setTimeout> | null = null;

const clearImageLoadTimer = () => {
  if (imageLoadTimer !== null) {
    clearTimeout(imageLoadTimer);
    imageLoadTimer = null;
  }
};

/** True while the bubble would render the loading spinner for an image whose
 *  download has actually started — i.e. an in-viewport image with file info,
 *  no preview/object URL, and no error yet. */
const imageSpinnerActive = computed(
  () =>
    props.message.type === MessageType.image &&
    hasFileInfo.value &&
    imageInViewport.value &&
    !feedImageSrc.value &&
    !fileState.value.error &&
    // Behind other downloads: those have deadlines of their own.
    !(fileState.value.loading && fileState.value.phase === null),
);

/** Arm the deadline when the spinner is genuinely in-flight, clear it
 *  otherwise. Idempotent so it can be re-run after a recycle reset without
 *  stacking timers. */
const syncImageLoadWatchdog = () => {
  if (imageSpinnerActive.value && !imageLoadTimedOut.value) {
    if (imageLoadTimer === null) {
      imageLoadTimer = setTimeout(() => {
        imageLoadTimer = null;
        // Re-check live state: a late objectUrl/error between arming and the
        // deadline must not be clobbered by a stale timeout.
        if (imageSpinnerActive.value) imageLoadTimedOut.value = true;
      }, IMAGE_LOAD_TIMEOUT_MS);
    }
  } else {
    clearImageLoadTimer();
  }
};

watch(imageSpinnerActive, syncImageLoadWatchdog, { immediate: true });
watch(() => [fileState.value.phase, fileState.value.loadedBytes], () => {
  clearImageLoadTimer();
  syncImageLoadWatchdog();
});

// Reset the watchdog when the bubble is recycled for a different message
// (virtual scroller reuse) so a fresh image isn't born already timed-out, and
// re-arm if the new message is itself a freshly-loading image.
watch(
  () => props.message.id,
  () => {
    imageLoadTimedOut.value = false;
    clearImageLoadTimer();
    syncImageLoadWatchdog();
  },
);

onBeforeUnmount(clearImageLoadTimer);

const handleMediaClick = () => {
  if (props.message.type === MessageType.image) {
    // Open the viewer when we have either the full object URL or a thumbnail
    // preview (unencrypted path); MediaViewer fetches the full-size on open.
    if (fileState.value.objectUrl || feedThumbnailSrc.value) {
      emit("openMedia", props.message);
    }
    return;
  }
  if (props.message.type === MessageType.video && fileState.value.objectUrl) {
    emit("openMedia", props.message);
  }
};

// In-flight guard for the file/audio bubble save button: prevents 5 rapid
// taps from creating 5 duplicate downloads (forta-bugs#758, WEE-25).
const isSavingFile = ref(false);

const handleFileDownload = async () => {
  if (isSavingFile.value) return;
  if (!props.message.fileInfo) return;
  isSavingFile.value = true;
  try {
    const url = fileState.value.objectUrl ?? await download(props.message);
    if (!url) return;
    const mime = props.message.fileInfo.type || "";
    const isMedia = mime.startsWith("image/") || mime.startsWith("video/");
    try {
      await saveFile(url, props.message.fileInfo.name, mime);
      showToast(t(isMedia ? "media.savedToGallery" : "media.savedToDownloads"), "success");
    } catch (e) {
      console.error("[MessageBubble] save failed:", e);
      showToast(t("media.saveFailed"), "error");
    }
  } finally {
    isSavingFile.value = false;
  }
};

const retryDownload = () => {
  // Clear stale error so download() can run again
  const state = getState(fileCacheKey.value);
  state.error = null;
  state.errorKind = null;
  // Reset the image spinner watchdog so the retry shows the spinner again
  // rather than the timed-out error overlay (WEE-90 H3).
  imageLoadTimedOut.value = false;
  clearImageLoadTimer();
  // forceRefetch drops any cached objectUrl and re-runs fetch+decrypt so the
  // retry actually re-hits the network (and the mirror host on the next
  // attempt) instead of replaying the same stale failure.
  download(props.message, undefined, { forceRefetch: true });
};

/** Manual escape hatch for crypto/decryption errors: the auto-bug-report
 *  pipeline blacklists those failures (#290–300), so the user explicitly
 *  opens the modal from the friendly error UI when they really want to
 *  report it. */
const reportDownloadProblem = () => {
  useBugReport().open({
    context: tRaw("bugReport.ctx.fileDownload"),
    error: fileState.value.error ?? "Unknown file-download error",
  });
};

/** Abort handle for the video download started from this bubble. The ring
 *  offers a cancel only while it is set: a download started elsewhere (the
 *  media viewer, another consumer) has no handle here to abort. */
const videoLoadAbort = shallowRef<AbortController | null>(null);

const startVideoLoad = (opts?: { forceRefetch?: boolean }) => {
  if (!props.message.fileInfo) return;
  // download() ignores a second call while one is in flight; a fresh handle
  // here would cancel nothing.
  if (fileState.value.loading) return;
  const ac = new AbortController();
  videoLoadAbort.value = ac;
  void download(props.message, ac.signal, opts).finally(() => {
    if (videoLoadAbort.value === ac) videoLoadAbort.value = null;
  });
};

const handleVideoAudioLoad = () => {
  shouldAutoplayVideo = true;
  startVideoLoad();
};

/** Whether the video bytes are already in the persistent media cache: picks
 *  the play icon (opens instantly) vs the download icon (network fetch). */
const isVideoInMediaCache = ref(false);
watch(
  () => (isVideoMessage.value && !fileState.value.objectUrl ? props.message.fileInfo?.url ?? null : null),
  async (url) => {
    isVideoInMediaCache.value = false;
    const cache = getMediaCache();
    if (!url || !cache) return;
    const isCached = await cache.has(url);
    if (props.message.fileInfo?.url === url) isVideoInMediaCache.value = isCached;
  },
  { immediate: true },
);

const cancelVideoLoad = () => {
  shouldAutoplayVideo = false;
  videoLoadAbort.value?.abort();
  videoLoadAbort.value = null;
};

const retryVideoDownload = () => {
  const state = getState(fileCacheKey.value);
  state.error = null;
  state.errorKind = null;
  startVideoLoad({ forceRefetch: true });
};

/** Size shown on a video that has not been downloaded yet. */
const fileSizeText = computed(() => {
  const size = props.message.fileInfo?.size ?? 0;
  return size > 0 ? formatSize(size) : "";
});

/** Caption under the download ring: bytes received, or the decrypt stage. */
const downloadCaption = computed(() => {
  const state = fileState.value;
  if (state.phase === "decrypt") return t("message.decrypting");
  if (state.progress === null) return fileSizeText.value;
  const total = props.message.fileInfo?.size ?? 0;
  return total > 0
    ? `${formatSize(state.loadedBytes)} / ${formatSize(total)}`
    : `${state.progress}%`;
});

const handleReply = () => {
  chatStore.replyingTo = {
    id: props.message.id,
    senderId: props.message.senderId,
    content: props.message.content.slice(0, 150),
    type: props.message.type,
  };
};

const replyPreviewText = computed(() => {
  const reply = props.message.replyTo;
  if (!reply) return "";
  if (reply.deleted) return t("message.deleted");
  if (!reply.senderId && !reply.content) return "...";
  if (reply.type === MessageType.image) return "Photo";
  if (reply.type === MessageType.video) return "Video";
  if (reply.type === MessageType.videoCircle) return "Video message";
  if (reply.type === MessageType.audio) return "Voice message";
  if (reply.type === MessageType.file) return reply.content || "File";
  const text = stripBastyonLinks(stripMentionAddresses(reply.content, (id) => chatStore.getLocalAlias(id)));
  return (text.length > 100 ? text.slice(0, 100) + "\u2026" : text) || "...";
});

const replyPreviewSender = computed(() => {
  const reply = props.message.replyTo;
  if (!reply || reply.deleted) return "";
  if (!reply.senderId) return "...";
  return chatStore.getDisplayName(reply.senderId);
});
</script>

<template>
  <div
    class="message-bubble group relative flex gap-2 transition-opacity"
    :class="props.isOwn ? 'flex-row-reverse' : 'flex-row'"
    :style="swipeStyle"
    @pointerdown="onPointerdown"
    @pointermove="onPointermove"
    @pointerup="onPointerup"
    @pointerleave="onPointerleave"
    @contextmenu.prevent="handleRightClick"
    @touchstart="onTouchstart"
    @touchmove="onTouchmove"
    @touchend="onTouchend"
  >
    <!-- Swipe reply arrow (behind message, shown on left swipe) -->
    <div
      v-if="swipeOffsetX > 0 && swipeDirection === 'left'"
      class="absolute right-0 top-1/2 flex h-8 w-8 translate-x-10 -translate-y-1/2 items-center justify-center rounded-full bg-color-bg-ac text-white"
      :style="{ opacity: swipeArrowOpacity }"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="9 17 4 12 9 7" />
        <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
      </svg>
    </div>

    <!-- Reveal actions (behind message, for own messages on right swipe) -->
    <div
      v-if="isOwn && swipeDirection === 'right' && swipeOffsetX > 0"
      class="absolute left-0 top-0 bottom-0 flex items-center gap-1 pl-2"
      :class="{ 'pointer-events-none': isSwiping }"
    >
      <button @click="onDeleteAction" class="flex size-10 items-center justify-center rounded-full bg-color-bad/20 text-color-bad">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
      </button>
      <button @click="onForwardAction" class="flex size-10 items-center justify-center rounded-full bg-color-bg-ac/20 text-color-bg-ac">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="15 17 20 12 15 7" /><path d="M4 18v-2a4 4 0 0 1 4-4h12" />
        </svg>
      </button>
    </div>

    <!-- Selection checkbox -->
    <div v-if="chatStore.selectionMode" class="flex shrink-0 items-center" @click.stop="handleBubbleClick">
      <div
        class="flex h-5 w-5 items-center justify-center rounded-full border-2 transition-colors"
        :class="isSelected ? 'border-color-bg-ac bg-color-bg-ac' : 'border-neutral-grad-2'"
      >
        <svg v-if="isSelected" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </div>
    </div>

    <!-- Avatar slot -->
    <div
      v-if="!chatStore.selectionMode && !props.isOwn && props.showAvatar && themeStore.showAvatarsInChat"
      class="shrink-0 cursor-pointer self-end"
      @click.stop="openUserProfile?.(props.message.senderId)"
    >
      <slot name="avatar" />
    </div>
    <div v-else-if="!chatStore.selectionMode && !props.isOwn && themeStore.showAvatarsInChat" class="w-8 shrink-0" />

    <!-- Bubble container -->
    <div
      class="relative min-w-0 overflow-hidden"
      :class="isVideoMessage ? 'w-[97%] md:w-[80%] lg:w-[65%]' : 'max-w-[85%] md:max-w-[80%] lg:max-w-[65%]'"
    >
      <!-- Selection tap-target: while selecting, a tap anywhere on the bubble
           toggles selection instead of opening media / replies / downloads.
           Overlaying the whole bubble (vs the tiny checkbox only) is what makes
           multi-select usable on mobile (WEE-66 / #863, #924). -->
      <div
        v-if="chatStore.selectionMode"
        class="absolute inset-0 z-20 cursor-pointer"
        @click.stop="handleBubbleClick"
      />
      <!-- Reply action (on hover) -->
      <button
        class="absolute top-1/2 hidden h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-text-on-main-bg-color opacity-0 transition-opacity hover:bg-neutral-grad-0 group-hover:flex group-hover:opacity-100"
        :class="props.isOwn ? '-left-8' : '-right-8'"
        :title="t('contextMenu.reply')"
        @click="handleReply"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="9 17 4 12 9 7" />
          <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
        </svg>
      </button>

      <!-- Deleted message -->
      <div
        v-if="message.deleted"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own/60' : 'bg-chat-bubble-other/60']"
      >
        <div class="flex items-center gap-1.5 text-sm italic" :class="props.isOwn ? 'text-white/50' : 'text-text-on-main-bg-color'">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="shrink-0">
            <circle cx="12" cy="12" r="10" /><line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
          </svg>
          {{ t('message.deleted') }}
        </div>
      </div>

      <!-- Undecrypted message — distinct state with auto-retry + refresh button -->
      <div
        v-else-if="isUndecrypted"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own/70' : 'bg-chat-bubble-other/70']"
      >
        <EncryptedMessageNotice :message="message" :is-own="props.isOwn" />
        <span
          v-if="themeStore.showTimestamps"
          class="mt-0.5 block text-right text-[10px]"
          :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'"
        >{{ time }}</span>
      </div>

      <!-- Image message -->
      <div
        v-else-if="message.type === MessageType.image && hasFileInfo"
        class="overflow-hidden rounded-bubble"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own' : 'bg-chat-bubble-other', (message.replyTo || message.forwardedFrom) ? 'min-w-[180px]' : '']"
        :style="imageBubbleStyle"
      >
        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="truncate px-3 pt-1.5 text-[11px] italic"
          :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
          {{ t("message.forwardedFrom", { name: forwardedFromName }) }}
        </div>
        <!-- Reply preview -->
        <div
          v-if="message.replyTo"
          class="mx-2 mt-1.5 flex items-start gap-1.5 overflow-hidden rounded-lg px-2 py-1"
          :class="[props.isOwn ? 'bg-white/10' : 'bg-black/5', message.replyTo?.deleted ? 'cursor-default' : 'cursor-pointer']"
          @click.stop="!message.replyTo?.deleted && emit('scrollToReply', message.replyTo.id)"
        >
          <div class="w-0.5 shrink-0 self-stretch rounded-full"
            :class="props.isOwn ? 'bg-white/70' : 'bg-color-bg-ac'" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11px] font-medium"
              :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
              {{ replyPreviewSender }}
            </div>
            <div class="truncate text-[11px] opacity-70">{{ replyPreviewText }}</div>
          </div>
        </div>
        <div ref="imageContainerRef" class="relative cursor-pointer" @click="handleMediaClick">
          <div
            v-if="!feedImageSrc && !imageLoadTimedOut && (fileState.loading || (!fileState.objectUrl && !fileState.error))"
            class="flex items-center justify-center bg-neutral-grad-0"
            :style="imagePlaceholderStyle"
          >
            <!-- Off-screen images have not started downloading (gated on the
                 viewport); a static placeholder keeps idle chats from spinning. -->
            <div
              v-if="imageInViewport || fileState.loading"
              class="contain-strict h-8 w-8 animate-spin rounded-full border-2 border-color-bg-ac border-t-transparent"
            />
          </div>
          <div
            v-else-if="fileState.error && fileState.errorKind === 'crypto'"
            class="flex flex-col items-center justify-center gap-1 bg-neutral-grad-0 px-3 py-2 text-center text-xs text-color-bad"
            :style="imagePlaceholderStyle"
          >
            <span class="font-medium">{{ t('chat.decryptError.title') }}</span>
            <span class="text-[10px] opacity-70">{{ isOwn ? t('chat.decryptError.askSelf') : t('chat.decryptError.askResend') }}</span>
            <div class="mt-1 flex items-center gap-2">
              <button type="button" class="rounded-md bg-color-bg-ac px-2 py-0.5 text-[11px] font-medium text-text-on-bg-ac-color" @click.stop="retryDownload">{{ t('chat.decryptError.retry') }}</button>
              <button type="button" class="text-[10px] underline opacity-70" @click.stop="reportDownloadProblem">{{ t('chat.decryptError.reportProblem') }}</button>
            </div>
          </div>
          <div
            v-else-if="fileState.error || imageLoadTimedOut"
            class="flex cursor-pointer flex-col items-center justify-center gap-1 bg-neutral-grad-0 text-xs text-color-bad"
            :style="imagePlaceholderStyle"
            @click.stop="retryDownload"
          >
            <span>{{ t('message.failedToLoadImage') }}</span>
            <span class="text-[10px] opacity-60">{{ t('message.tapToRetry') }}</span>
          </div>
          <div
            v-else-if="fileState.objectUrl && imageDecodeFailed"
            class="flex flex-col items-center justify-center gap-1 bg-neutral-grad-0 px-3 py-4 text-center text-xs text-text-on-main-bg-color/70"
            :style="imagePlaceholderStyle"
          >
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21 15 16 10 5 21" />
            </svg>
            <span class="truncate max-w-full font-medium">{{ message.fileInfo?.name }}</span>
            <span v-if="isLikelyHeic" class="text-[10px] opacity-70">{{ t('message.heicNotSupported') }}</span>
          </div>
          <img v-else-if="feedImageSrc" :src="feedImageSrc" alt="" class="block max-h-[460px] max-w-full object-cover select-none [-webkit-touch-callout:none] [-webkit-user-drag:none]" draggable="false" :style="imageStyle" @load="imageLoaded = true; emit('resize')" @error="onFeedImageError" />
          <!-- WEE-91: placeholder over the image until it paints — never the alt filename -->
          <div
            v-if="showImagePlaceholder"
            class="absolute left-0 top-0 flex items-center justify-center bg-neutral-grad-0"
            :style="imagePlaceholderStyle"
          >
            <div class="contain-strict h-8 w-8 animate-spin rounded-full border-2 border-color-bg-ac border-t-transparent" />
          </div>
          <!-- Upload progress overlay -->
          <div v-if="isUploading" class="absolute inset-0 flex items-center justify-center bg-black/30">
            <button class="relative flex h-14 w-14 items-center justify-center" @click.stop="emit('cancelUpload', message)">
              <svg class="h-full w-full" viewBox="0 0 36 36">
                <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-opacity="0.3" stroke-width="2.5" />
                <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-width="2.5"
                  :stroke-dasharray="94.25" :stroke-dashoffset="94.25 - (94.25 * (message.uploadProgress ?? 0) / 100)"
                  stroke-linecap="round" transform="rotate(-90 18 18)" class="transition-[stroke-dashoffset] duration-300" />
              </svg>
              <svg class="absolute h-3.5 w-3.5" viewBox="0 0 14 14" fill="none">
                <path d="M3 3l8 8M11 3l-8 8" stroke="white" stroke-width="2" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <!-- Sending spinner (no progress info, legacy fallback) -->
          <div v-else-if="isSending" class="absolute inset-0 flex items-center justify-center bg-black/30">
            <div class="contain-strict h-8 w-8 animate-spin rounded-full border-3 border-white border-t-transparent" />
          </div>
          <!-- Failed overlay: 413 → delete only; otherwise retry -->
          <div v-if="isFailed && hasFileInfo" class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40 px-3 text-center">
            <p class="text-xs font-medium text-white">{{ failedUploadLabel }}</p>
            <button
              v-if="isServerFileTooLarge"
              class="flex flex-col items-center gap-1 text-white"
              data-testid="delete-failed-upload"
              @click.stop="emit('cancelUpload', message)"
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              </svg>
              <span class="text-xs font-medium">{{ t('message.deleteFailedSend') }}</span>
            </button>
            <button
              v-else
              class="flex flex-col items-center gap-1 text-white"
              @click.stop="emit('retryMedia', message)"
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
              <span class="text-xs font-medium">{{ t('message.retry') }}</span>
            </button>
          </div>
          <div v-if="themeStore.showTimestamps && !message.fileInfo?.caption" class="absolute bottom-1 right-2 flex items-center gap-1 rounded-full bg-black/40 px-2 py-0.5">
            <span class="text-[10px] text-white/90">{{ time }}</span>
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" light clickable-error @failed-click="toggleSendError" />
          </div>
        </div>

        <!-- Caption -->
        <div
          v-if="message.fileInfo?.caption"
          class="px-3 py-1.5 text-chat-base"
          :class="props.isOwn ? 'text-text-on-bg-ac-color' : 'text-text-color'"
        >
          <MessageContent :text="message.fileInfo.caption" @mention-click="(userId) => openUserProfile?.(hexDecode(userId))" />
          <span
            v-if="themeStore.showTimestamps"
            class="relative -bottom-[3px] ml-2 inline-flex items-center gap-0.5 whitespace-nowrap align-bottom text-[10px]"
            :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'"
          >
            {{ time }}
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
          </span>
        </div>

        <!-- Reactions row -->
        <div v-if="message.reactions && Object.keys(message.reactions).length" class="px-2 pb-1">
          <ReactionRow :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
        </div>

      </div>

      <!-- Video Circle (video note) message -->
      <div
        v-else-if="message.type === MessageType.videoCircle && hasFileInfo"
        class="relative inline-block"
      >
        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="mb-1 truncate text-[11px] italic"
          :class="props.isOwn ? 'text-text-on-bg-ac-color/70' : 'text-color-bg-ac'">
          {{ t("message.forwardedFrom", { name: forwardedFromName }) }}
        </div>
        <VideoCirclePlayer :message="message" :is-own="props.isOwn" />
        <!-- Upload progress overlay for video circle -->
        <div v-if="isUploading" class="absolute inset-0 flex items-center justify-center rounded-full bg-black/30">
          <button class="relative flex h-14 w-14 items-center justify-center" @click.stop="emit('cancelUpload', message)">
            <svg class="h-full w-full" viewBox="0 0 36 36">
              <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-opacity="0.3" stroke-width="2.5" />
              <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-width="2.5"
                :stroke-dasharray="94.25" :stroke-dashoffset="94.25 - (94.25 * (message.uploadProgress ?? 0) / 100)"
                stroke-linecap="round" transform="rotate(-90 18 18)" class="transition-[stroke-dashoffset] duration-300" />
            </svg>
            <svg class="absolute h-3.5 w-3.5" viewBox="0 0 14 14" fill="none">
              <path d="M3 3l8 8M11 3l-8 8" stroke="white" stroke-width="2" stroke-linecap="round"/>
            </svg>
          </button>
        </div>
        <div v-else-if="isSending" class="absolute inset-0 flex items-center justify-center rounded-full bg-black/30">
          <div class="contain-strict h-8 w-8 animate-spin rounded-full border-3 border-white border-t-transparent" />
        </div>
        <div v-if="isFailed && hasFileInfo" class="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-full bg-black/40 px-2 text-center">
          <p class="text-[10px] font-medium leading-tight text-white">{{ failedUploadLabel }}</p>
          <button
            v-if="isServerFileTooLarge"
            class="flex flex-col items-center gap-1 text-white"
            data-testid="delete-failed-upload"
            @click.stop="emit('cancelUpload', message)"
          >
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
            <span class="text-xs font-medium">{{ t('message.deleteFailedSend') }}</span>
          </button>
          <button
            v-else
            class="flex flex-col items-center gap-1 text-white"
            @click.stop="emit('retryMedia', message)"
          >
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
            </svg>
            <span class="text-xs font-medium">{{ t('message.retry') }}</span>
          </button>
        </div>
        <!-- Timestamp below the circle -->
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center gap-1" :class="props.isOwn ? 'justify-end text-text-on-main-bg-color' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <!-- Reactions row -->
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- Video message -->
      <div
        v-else-if="message.type === MessageType.video && hasFileInfo"
        class="overflow-hidden rounded-bubble"
        :class="[tailClass, props.isOwn ? 'ml-auto' : '', isVideoCardDark ? 'bg-black' : props.isOwn ? 'bg-chat-bubble-own' : 'bg-chat-bubble-other', (message.replyTo || message.forwardedFrom) ? 'min-w-[180px]' : '']"
        :style="videoBubbleStyle"
      >
        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="truncate px-3 pt-1.5 text-[11px] italic"
          :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
          {{ t("message.forwardedFrom", { name: forwardedFromName }) }}
        </div>
        <!-- Reply preview -->
        <div
          v-if="message.replyTo"
          class="mx-2 mt-1.5 flex items-start gap-1.5 overflow-hidden rounded-lg px-2 py-1"
          :class="[props.isOwn ? 'bg-white/10' : 'bg-black/5', message.replyTo?.deleted ? 'cursor-default' : 'cursor-pointer']"
          @click.stop="!message.replyTo?.deleted && emit('scrollToReply', message.replyTo.id)"
        >
          <div class="w-0.5 shrink-0 self-stretch rounded-full"
            :class="props.isOwn ? 'bg-white/70' : 'bg-color-bg-ac'" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11px] font-medium"
              :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
              {{ replyPreviewSender }}
            </div>
            <div class="truncate text-[11px] opacity-70">{{ replyPreviewText }}</div>
          </div>
        </div>
        <div
          class="video-bubble-frame relative w-full overflow-hidden bg-black"
          :style="videoAspectStyle"
          data-testid="video-bubble-frame"
        >
          <VideoPlaceholderPattern v-if="!fileState.objectUrl" />
          <VideoJsFrame
            v-if="fileState.objectUrl && isVideoShellReady"
            :enabled="isVideoJsEnabled"
          >
            <video
              ref="inlineVideoRef"
              :src="fileState.objectUrl"
              :poster="videoPosterUrl ?? BLANK_VIDEO_POSTER"
              :controls="isVideoPlaying && !isVideoJsEnabled"
              :controlslist="isVideoPlaying && !isVideoJsEnabled ? 'nodownload' : undefined"
              playsinline
              preload="metadata"
              draggable="false"
              class="block h-full w-full object-contain select-none [-webkit-touch-callout:none] [-webkit-user-drag:none]"
              @loadedmetadata="onInlineVideoLoadedMetadata"
              @canplay="onInlineVideoCanPlay"
              @error="onInlineVideoError"
              @play="isVideoPlaying = true"
              @pause="isVideoPlaying = false"
              @ended="isVideoPlaying = false"
            />
          </VideoJsFrame>
          <!-- File is here, the player chunk is still loading -->
          <div v-else-if="fileState.objectUrl" class="flex h-full w-full items-center justify-center" data-testid="video-player-loading">
            <div class="contain-strict h-8 w-8 animate-spin rounded-full border-[3px] border-white/30 border-t-white" />
          </div>
          <div v-else-if="fileState.loading" class="relative flex h-full w-full items-center justify-center">
            <MediaDownloadProgress
              :phase="fileState.phase"
              :progress="fileState.progress"
              :caption="downloadCaption"
              :cancellable="videoLoadAbort !== null"
              @cancel="cancelVideoLoad"
            />
          </div>
          <!-- Download failed: say so and offer a retry. Without this branch a
               failed download fell through to the play button below and looked
               exactly like a video that had not been loaded yet. -->
          <div
            v-else-if="fileState.error"
            class="relative flex h-full w-full flex-col items-center justify-center gap-1.5 px-3 text-center text-xs text-color-bad"
            data-testid="video-download-error"
          >
            <template v-if="fileState.errorKind === 'crypto'">
              <span class="font-medium">{{ t('chat.decryptError.title') }}</span>
              <span class="text-[10px] opacity-70">{{ isOwn ? t('chat.decryptError.askSelf') : t('chat.decryptError.askResend') }}</span>
            </template>
            <span v-else class="font-medium">{{ t('message.videoDownloadFailed') }}</span>
            <div class="mt-0.5 flex items-center gap-2">
              <button type="button" class="rounded-md bg-color-bg-ac px-3 py-1 text-[11px] font-medium text-text-on-bg-ac-color" @click.stop="retryVideoDownload">{{ t('message.retry') }}</button>
              <button v-if="fileState.errorKind === 'crypto'" type="button" class="text-[10px] underline opacity-70" @click.stop="reportDownloadProblem">{{ t('chat.decryptError.reportProblem') }}</button>
            </div>
          </div>
          <button v-else type="button" class="relative flex h-full w-full items-center justify-center transition-colors hover:bg-white/5" @click="handleVideoAudioLoad">
            <span class="flex h-14 w-14 items-center justify-center rounded-full bg-color-bg-ac/90 text-white shadow-lg">
              <svg v-if="isVideoInMediaCache" width="22" height="22" viewBox="0 0 24 24" fill="currentColor" data-testid="video-play-icon"><polygon points="6 4 20 12 6 20 6 4" /></svg>
              <svg v-else width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" data-testid="video-download-icon"><path d="M12 4v11" /><polyline points="7 10 12 15 17 10" /><path d="M5 20h14" /></svg>
            </span>
            <span
              v-if="fileSizeText"
              class="pointer-events-none absolute left-2 top-2 rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] font-medium leading-none text-white"
              data-testid="video-size-badge"
            >
              {{ fileSizeText }}
            </span>
          </button>
          <button
            v-if="fileState.objectUrl && isVideoShellReady && !isVideoJsEnabled && !isVideoPlaying && !isUploading && !isSending && !isFailed && !videoPlaybackError"
            type="button"
            class="absolute inset-0 flex items-center justify-center bg-black/15 transition-colors hover:bg-black/25"
            aria-label="Play video"
            @click.stop="playInlineVideo"
          >
            <span class="flex h-14 w-14 items-center justify-center rounded-full bg-black/55 backdrop-blur-sm shadow-lg ring-1 ring-white/15">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="white"><polygon points="6 4 20 12 6 20 6 4" /></svg>
            </span>
          </button>
          <div
            v-if="videoDurationText && !isVideoJsEnabled && !isVideoPlaying && !videoPlaybackError"
            class="pointer-events-none absolute bottom-2 right-2 rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] font-medium leading-none text-white"
          >
            {{ videoDurationText }}
          </div>
          <!--
            Typed playback-error overlay (WEE-21). Sits above the duration
            badge / play-button overlay so a failed decode shows specific
            UX instead of an eternal spinner. Codec-unsupported renders
            only the download button; transient errors add a retry.
          -->
          <div
            v-if="videoPlaybackError && !isUploading && !isSending"
            class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 px-4 text-center text-white"
          >
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span class="text-xs font-medium">{{ videoErrorMessage }}</span>
            <div class="flex gap-2">
              <button
                v-if="videoCanRetry"
                type="button"
                class="rounded-md bg-white/15 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-white/25"
                @click.stop="retryVideoPlayback"
              >
                {{ t('message.retry') }}
              </button>
              <button
                type="button"
                class="rounded-md bg-color-bg-ac px-3 py-1.5 text-xs font-medium text-text-on-bg-ac-color transition-opacity hover:opacity-90 disabled:opacity-60"
                :disabled="isSavingFile"
                @click.stop="handleFileDownload"
              >
                {{ t('message.videoDownload') }}
              </button>
            </div>
          </div>
          <!-- Upload progress overlay for video -->
          <div v-if="isUploading" class="absolute inset-0 flex items-center justify-center bg-black/30">
            <button class="relative flex h-14 w-14 items-center justify-center" @click.stop="emit('cancelUpload', message)">
              <svg class="h-full w-full" viewBox="0 0 36 36">
                <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-opacity="0.3" stroke-width="2.5" />
                <circle cx="18" cy="18" r="15" fill="none" stroke="white" stroke-width="2.5"
                  :stroke-dasharray="94.25" :stroke-dashoffset="94.25 - (94.25 * (message.uploadProgress ?? 0) / 100)"
                  stroke-linecap="round" transform="rotate(-90 18 18)" class="transition-[stroke-dashoffset] duration-300" />
              </svg>
              <svg class="absolute h-3.5 w-3.5" viewBox="0 0 14 14" fill="none">
                <path d="M3 3l8 8M11 3l-8 8" stroke="white" stroke-width="2" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <div v-else-if="isSending" class="absolute inset-0 flex items-center justify-center bg-black/30">
            <div class="contain-strict h-8 w-8 animate-spin rounded-full border-3 border-white border-t-transparent" />
          </div>
          <div v-if="isFailed && hasFileInfo && !videoPlaybackError" class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40 px-3 text-center">
            <p class="text-xs font-medium text-white">{{ failedUploadLabel }}</p>
            <button
              v-if="isServerFileTooLarge"
              class="flex flex-col items-center gap-1 text-white"
              data-testid="delete-failed-upload"
              @click.stop="emit('cancelUpload', message)"
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              </svg>
              <span class="text-xs font-medium">{{ t('message.deleteFailedSend') }}</span>
            </button>
            <button
              v-else
              class="flex flex-col items-center gap-1 text-white"
              @click.stop="emit('retryMedia', message)"
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
              <span class="text-xs font-medium">{{ t('message.retry') }}</span>
            </button>
          </div>
        </div>
        <div v-if="!message.fileInfo?.caption" class="flex items-center justify-between px-3 py-1.5">
          <span class="truncate text-xs" :class="props.isOwn || isVideoCardDark ? 'text-white/70' : 'text-text-on-main-bg-color'">{{ message.fileInfo?.name }}</span>
          <div v-if="themeStore.showTimestamps" class="flex items-center gap-1" :class="props.isOwn || isVideoCardDark ? 'text-white/60' : 'text-text-on-main-bg-color'">
            <span class="text-[10px]">{{ time }}</span>
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
          </div>
        </div>
        <!-- Caption -->
        <div
          v-if="message.fileInfo?.caption"
          class="px-3 py-1.5 text-chat-base"
          :class="props.isOwn ? 'text-text-on-bg-ac-color' : 'text-text-color'"
        >
          <MessageContent :text="message.fileInfo.caption" @mention-click="(userId) => openUserProfile?.(hexDecode(userId))" />
          <span
            v-if="themeStore.showTimestamps"
            class="relative -bottom-[3px] ml-2 inline-flex items-center gap-0.5 whitespace-nowrap align-bottom text-[10px]"
            :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'"
          >
            {{ time }}
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
          </span>
        </div>
        <!-- Reactions row -->
        <div v-if="message.reactions && Object.keys(message.reactions).length" class="px-2 pb-1">
          <ReactionRow :reactions="message.reactions" :is-own="props.isOwn || isVideoCardDark" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
        </div>
      </div>

      <!-- Audio message (voice recording only — generic audio files fall
           through to the file branch below) -->
      <div
        v-else-if="isVoiceAudio && hasFileInfo"
        class="min-w-[240px] rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
      >
        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="mb-1 truncate text-[11px] italic"
          :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
          {{ t('message.forwardedFrom', { name: forwardedFromName }) }}
        </div>
        <!-- Reply preview -->
        <div
          v-if="message.replyTo"
          class="mb-1 flex items-start gap-1.5 overflow-hidden rounded-lg px-2 py-1"
          :class="[props.isOwn ? 'bg-white/10' : 'bg-black/5', message.replyTo?.deleted ? 'cursor-default' : 'cursor-pointer']"
          @click.stop="!message.replyTo?.deleted && emit('scrollToReply', message.replyTo.id)"
        >
          <div class="w-0.5 shrink-0 self-stretch rounded-full"
            :class="props.isOwn ? 'bg-white/70' : 'bg-color-bg-ac'" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11px] font-medium"
              :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
              {{ replyPreviewSender }}
            </div>
            <div class="truncate text-[11px] opacity-70">{{ replyPreviewText }}</div>
          </div>
        </div>
        <!-- Replace the silent voice player with a typed decrypt-error block
             when the download/decrypt failed (forta-bugs#456 / WEE-50).
             Without the v-if guard the player would render an empty bar
             underneath the error UI. -->
        <VoiceMessage
          v-if="!(fileState.error && fileState.errorKind === 'crypto')"
          :message="message"
          :is-own="props.isOwn"
        />
        <div v-if="fileState.error && fileState.errorKind === 'crypto'" class="mt-1 flex flex-col gap-0.5">
          <p class="text-xs font-medium text-color-bad">{{ t('chat.decryptError.title') }}</p>
          <p class="text-[11px] opacity-70">{{ isOwn ? t('chat.decryptError.askSelf') : t('chat.decryptError.askResend') }}</p>
          <div class="mt-0.5 flex items-center gap-3">
            <button type="button" class="text-xs font-medium text-color-bg-ac" @click.stop="retryDownload">{{ t('chat.decryptError.retry') }}</button>
            <button type="button" class="text-[11px] opacity-60 underline" @click.stop="reportDownloadProblem">{{ t('chat.decryptError.reportProblem') }}</button>
          </div>
        </div>
        <p v-else-if="fileState.error" class="mt-1 text-xs text-color-bad">{{ fileState.error }}</p>
        <!-- Upload progress with cancel for audio -->
        <div v-if="isUploading" class="mt-1 flex items-center gap-2">
          <button class="relative flex h-8 w-8 shrink-0 items-center justify-center" @click.stop="emit('cancelUpload', message)">
            <svg class="h-full w-full" viewBox="0 0 36 36">
              <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" stroke-opacity="0.2" stroke-width="2.5" />
              <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" stroke-width="2.5"
                :stroke-dasharray="94.25" :stroke-dashoffset="94.25 - (94.25 * (message.uploadProgress ?? 0) / 100)"
                stroke-linecap="round" transform="rotate(-90 18 18)" class="transition-[stroke-dashoffset] duration-300" />
            </svg>
            <svg class="absolute h-2.5 w-2.5" viewBox="0 0 14 14" fill="none">
              <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            </svg>
          </button>
          <span class="text-xs opacity-60">{{ message.uploadProgress }}%</span>
        </div>
        <!-- Inherit the outgoing bubble's foreground so Retry stays visible. -->
        <div v-if="isFailed && hasFileInfo" class="mt-1 flex flex-col gap-1">
          <p class="text-xs font-medium">{{ failedUploadLabel }}</p>
          <div class="flex items-center gap-2">
            <button
              v-if="isServerFileTooLarge || isAttachmentMissing"
              class="text-xs font-medium underline"
              data-testid="delete-failed-upload"
              @click.stop="emit('cancelUpload', message)"
            >{{ t('message.deleteFailedSend') }}</button>
            <template v-else>
              <button class="text-xs font-medium underline" @click.stop="emit('retryMedia', message)">{{ t('message.retry') }}</button>
              <button class="text-xs opacity-80" @click.stop="emit('cancelUpload', message)">{{ t('messageList.cancel') }}</button>
            </template>
          </div>
        </div>
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center justify-end gap-1" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <!-- Reactions row -->
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- File message -->
      <div
        v-else-if="isFile && hasFileInfo"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
      >
        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="mb-1 truncate text-[11px] italic"
          :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
          {{ t('message.forwardedFrom', { name: forwardedFromName }) }}
        </div>
        <!-- Reply preview -->
        <div
          v-if="message.replyTo"
          class="mb-1 flex items-start gap-1.5 overflow-hidden rounded-lg px-2 py-1"
          :class="[props.isOwn ? 'bg-white/10' : 'bg-black/5', message.replyTo?.deleted ? 'cursor-default' : 'cursor-pointer']"
          @click.stop="!message.replyTo?.deleted && emit('scrollToReply', message.replyTo.id)"
        >
          <div class="w-0.5 shrink-0 self-stretch rounded-full"
            :class="props.isOwn ? 'bg-white/70' : 'bg-color-bg-ac'" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11px] font-medium"
              :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
              {{ replyPreviewSender }}
            </div>
            <div class="truncate text-[11px] opacity-70">{{ replyPreviewText }}</div>
          </div>
        </div>
        <button
          class="flex w-full items-center gap-3 text-left disabled:opacity-60"
          :disabled="isSavingFile"
          @click="handleFileDownload"
        >
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" :class="props.isOwn ? 'bg-white/20' : 'bg-color-bg-ac/10'">
            <svg v-if="fileState.loading" class="contain-strict h-5 w-5 animate-spin" :class="props.isOwn ? 'text-white' : 'text-color-bg-ac'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10" stroke-dasharray="31.4 31.4" /></svg>
            <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" :class="props.isOwn ? 'text-white' : 'text-color-bg-ac'">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" />
            </svg>
          </div>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium">{{ message.fileInfo?.name }}</p>
            <p class="text-xs opacity-60">
              <template v-if="fileState.loading && (fileState.phase === 'decrypt' || fileState.progress !== null)">{{ downloadCaption }}</template>
              <template v-else>
                {{ formatSize(message.fileInfo?.size ?? 0) }}
                <template v-if="fileIcon !== 'file'"> &middot; {{ fileIcon.toUpperCase() }}</template>
              </template>
            </p>
          </div>
          <svg v-if="!fileState.loading" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 opacity-60">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
        <div v-if="fileState.error && fileState.errorKind === 'crypto'" class="mt-1 flex flex-col gap-0.5">
          <p class="text-xs font-medium text-color-bad">{{ t('chat.decryptError.title') }}</p>
          <p class="text-[11px] opacity-70">{{ isOwn ? t('chat.decryptError.askSelf') : t('chat.decryptError.askResend') }}</p>
          <div class="mt-0.5 flex items-center gap-3">
            <button type="button" class="text-xs font-medium text-color-bg-ac" @click.stop="retryDownload">{{ t('chat.decryptError.retry') }}</button>
            <button type="button" class="text-[11px] opacity-60 underline" @click.stop="reportDownloadProblem">{{ t('chat.decryptError.reportProblem') }}</button>
          </div>
        </div>
        <p v-else-if="fileState.error" class="mt-1 text-xs text-color-bad">{{ fileState.error }}</p>
        <!-- Upload progress with cancel for file -->
        <div v-if="isUploading" class="mt-1 flex items-center gap-2">
          <button class="relative flex h-8 w-8 shrink-0 items-center justify-center" @click.stop="emit('cancelUpload', message)">
            <svg class="h-full w-full" viewBox="0 0 36 36">
              <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" stroke-opacity="0.2" stroke-width="2.5" />
              <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" stroke-width="2.5"
                :stroke-dasharray="94.25" :stroke-dashoffset="94.25 - (94.25 * (message.uploadProgress ?? 0) / 100)"
                stroke-linecap="round" transform="rotate(-90 18 18)" class="transition-[stroke-dashoffset] duration-300" />
            </svg>
            <svg class="absolute h-2.5 w-2.5" viewBox="0 0 14 14" fill="none">
              <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            </svg>
          </button>
          <span class="text-xs opacity-60">{{ message.uploadProgress }}%</span>
        </div>
        <!-- Failed file: 413 → delete only; otherwise retry -->
        <div v-if="isFailed && hasFileInfo" class="mt-1 flex flex-col gap-1">
          <p class="text-xs font-medium text-color-bad">{{ failedUploadLabel }}</p>
          <div class="flex items-center gap-2">
            <button
              v-if="isServerFileTooLarge"
              class="text-xs font-medium text-color-bad"
              data-testid="delete-failed-upload"
              @click.stop="emit('cancelUpload', message)"
            >{{ t('message.deleteFailedSend') }}</button>
            <template v-else>
              <button class="text-xs font-medium text-color-bg-ac" @click.stop="emit('retryMedia', message)">{{ t('message.retry') }}</button>
              <button class="text-xs opacity-60" @click.stop="emit('cancelUpload', message)">{{ t('messageList.cancel') }}</button>
            </template>
          </div>
        </div>
        <div v-if="message.fileInfo?.caption" class="mt-1 text-chat-base opacity-90">
          <MessageContent :text="message.fileInfo.caption" @mention-click="(userId) => openUserProfile?.(hexDecode(userId))" />
        </div>
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center justify-end gap-1" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <!-- Reactions row -->
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- Poll message -->
      <div
        v-else-if="message.type === MessageType.poll && message.pollInfo"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
      >
        <!-- Sender name in groups -->
        <div
          v-if="props.isGroup && !props.isOwn && props.isFirstInGroup"
          class="mb-0.5 cursor-pointer text-sm font-semibold"
          :class="{ 'italic opacity-70': senderDisplayResult.state === 'failed' }"
          :style="{ color: senderColor }"
          @click.stop="openUserProfile?.(message.senderId)"
        >
          {{ senderDisplayResult.text }}
        </div>
        <PollCard
          :message="message"
          :is-own="props.isOwn"
          @vote="(optionId: string) => emit('pollVote', message.id, optionId)"
          @end="emit('pollEnd', message.id)"
        />
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center justify-end gap-1" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- Legacy transfer message ({"_transfer":true,…} JSON from older Forta
           builds): only its txid is trusted — amount, sender and recipient come
           from the chain, like for the stx link new transfers are sent as. -->
      <div
        v-else-if="message.type === MessageType.transfer && message.transferInfo"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
      >
        <div
          v-if="props.isGroup && !props.isOwn && props.isFirstInGroup"
          class="mb-0.5 cursor-pointer text-sm font-semibold"
          :class="{ 'italic opacity-70': senderDisplayResult.state === 'failed' }"
          :style="{ color: senderColor }"
          @click.stop="openUserProfile?.(message.senderId)"
        >
          {{ senderDisplayResult.text }}
        </div>
        <!-- The JSON is any sender's text: a missing/garbage txid gets no card -->
        <TransactionLinkCard
          v-if="isTxid(message.transferInfo.txId)"
          :txid="message.transferInfo.txId.toLowerCase()"
          :is-own="props.isOwn"
        />
        <p
          v-if="message.transferInfo.message"
          class="select-text whitespace-pre-wrap break-words text-chat-base"
          data-testid="transfer-note"
        >{{ message.transferInfo.message }}</p>
        <!-- The payment itself is done: only the message about it is repeated. -->
        <div v-if="isFailed && props.isOwn" class="mt-1 flex flex-wrap gap-x-3 text-[11px] font-medium">
          <button type="button" data-testid="retry-transfer-notice" class="text-left underline" @click.stop="emit('retryMessage', message)">{{ t('message.retryTransferNotice') }}</button>
          <button type="button" class="underline" @click.stop="emit('cancelMessage', message)">{{ t('message.deleteFailedSend') }}</button>
        </div>
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center justify-end gap-1" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- External call-link message (WEE-57) -->
      <div
        v-else-if="message.type === MessageType.callLink && message.callLinkInfo"
        class="rounded-bubble px-3 py-2"
        :class="[tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
      >
        <div
          v-if="props.isGroup && !props.isOwn && props.isFirstInGroup"
          class="mb-0.5 cursor-pointer text-sm font-semibold"
          :class="{ 'italic opacity-70': senderDisplayResult.state === 'failed' }"
          :style="{ color: senderColor }"
          @click.stop="openUserProfile?.(message.senderId)"
        >
          {{ senderDisplayResult.text }}
        </div>
        <CallLinkCard :info="message.callLinkInfo" :is-own="props.isOwn" />
        <div v-if="themeStore.showTimestamps" class="mt-1 flex items-center justify-end gap-1" :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'">
          <span class="text-[10px]">{{ time }}</span>
          <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
        </div>
        <ReactionRow v-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>

      <!-- Text message (default) -->
      <div
        v-else
        class="rounded-bubble px-3 py-1.5"
        :class="jumboEmojiCount
          ? ['text-text-color', props.isOwn ? 'text-right' : '']
          : [tailClass, props.isOwn ? 'bg-chat-bubble-own text-text-on-bg-ac-color' : 'bg-chat-bubble-other text-text-color']"
        :data-jumbo-emoji="jumboEmojiCount || undefined"
      >
        <!-- Sender name in groups -->
        <div
          v-if="props.isGroup && !props.isOwn && props.isFirstInGroup"
          class="mb-0.5 cursor-pointer text-sm font-semibold"
          :class="{ 'italic opacity-70': senderDisplayResult.state === 'failed' }"
          :style="{ color: senderColor }"
          @click.stop="openUserProfile?.(message.senderId)"
        >
          {{ senderDisplayResult.text }}
        </div>

        <!-- Forwarded indicator -->
        <div v-if="message.forwardedFrom" class="mb-0.5 truncate text-[11px] italic"
          :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
          {{ t('message.forwardedFrom', { name: forwardedFromName }) }}
        </div>

        <!-- Reply preview -->
        <div
          v-if="message.replyTo"
          class="mb-1 flex items-start gap-1.5 overflow-hidden rounded-lg px-2 py-1"
          :class="[props.isOwn ? 'bg-white/10' : 'bg-black/5', message.replyTo?.deleted ? 'cursor-default' : 'cursor-pointer']"
          @click.stop="!message.replyTo?.deleted && emit('scrollToReply', message.replyTo.id)"
        >
          <div class="w-0.5 shrink-0 self-stretch rounded-full"
            :class="props.isOwn ? 'bg-white/70' : 'bg-color-bg-ac'" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11px] font-medium"
              :class="props.isOwn ? 'text-white/70' : 'text-color-bg-ac'">
              {{ replyPreviewSender }}
            </div>
            <div class="truncate text-[11px] opacity-70">{{ replyPreviewText }}</div>
          </div>
        </div>

        <!-- Message content with parsed links/mentions -->
        <div v-if="jumboEmojiCount" data-testid="jumbo-emoji">
          <div class="select-text whitespace-pre-wrap break-words" :class="jumboEmojiSizeClass">{{ props.message.content.trim() }}</div>
          <div
            v-if="themeStore.showTimestamps"
            class="flex items-center gap-0.5 text-[10px] text-text-on-main-bg-color"
            :class="props.isOwn ? 'justify-end' : ''"
          >
            <span v-if="message.edited" class="italic">{{ t('message.edited') }}</span>
            {{ time }}
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
          </div>
        </div>
        <div v-else class="text-chat-base">
          <MessageContent :text="props.message.content" :is-own="props.isOwn" :link-preview="props.message.linkPreview" @mention-click="(userId) => openUserProfile?.(hexDecode(userId))" />
          <!-- Inline timestamp (Telegram-style float) -->
          <span
            v-if="themeStore.showTimestamps"
            class="relative -bottom-[3px] ml-2 inline-flex items-center gap-0.5 whitespace-nowrap align-bottom text-[10px]"
            :class="props.isOwn ? 'text-white/60' : 'text-text-on-main-bg-color'"
          >
            <span v-if="message.edited" class="italic">{{ t('message.edited') }}</span>
            {{ time }}
            <MessageStatusIcon v-if="props.isOwn" :status="msgStatus" clickable-error @failed-click="toggleSendError" />
          </span>
        </div>

        <!-- Failed text message: retry / cancel bar -->
        <div v-if="isFailed && props.isOwn && !hasFileInfo" class="mt-1 flex items-center gap-1 text-[11px] text-[#FF4444]">
          <button
            type="button"
            data-testid="retry-message"
            class="flex items-center gap-1.5 rounded px-2 py-1 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
            @click.stop="emit('retryMessage', message)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
            </svg>
            {{ t('message.tapToRetry') }}
          </button>
          <button
            type="button"
            data-testid="cancel-message"
            class="rounded px-2 py-1 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
            @click.stop="emit('cancelMessage', message)"
          >
            {{ t('message.cancelSend') }}
          </button>
        </div>

        <!-- Send error details, toggled by the red (!) status icon -->
        <div
          v-if="isFailed && props.isOwn && isSendErrorShown"
          data-testid="send-error-details"
          class="mt-1 select-text break-words rounded bg-red-50 px-2 py-1 text-[11px] text-[#FF4444] dark:bg-red-900/20"
          @click.stop
        >
          <span class="font-medium">{{ t('message.sendErrorTitle') }}:</span>
          {{ isServerFileTooLarge ? t('errors.send.serverFileTooLarge') : (message.sendError || t('message.sendErrorUnknown')) }}
        </div>

        <!-- Reactions row. Jumbo emoji have no bubble, so the chips get a small
             bubble-colored backing to stay readable on the chat background. -->
        <div
          v-if="jumboEmojiCount && message.reactions && Object.keys(message.reactions).length"
          data-testid="jumbo-emoji-reactions"
          class="mt-1 inline-block rounded-bubble px-1.5 pb-1.5 pt-0.5"
          :class="props.isOwn ? 'bg-chat-bubble-own' : 'bg-chat-bubble-other'"
        >
          <ReactionRow :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
        </div>
        <ReactionRow v-else-if="message.reactions && Object.keys(message.reactions).length" :reactions="message.reactions" :is-own="props.isOwn" :my-address="props.myAddress" :message-id="message.id" @toggle="handleToggleReaction" @add-reaction="handleAddReaction" />
      </div>
    </div>
  </div>
</template>

