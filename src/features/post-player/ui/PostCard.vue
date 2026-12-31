<script setup lang="ts">
import { useAuthStore } from "@/entities/auth";
import type { BastyonPostData } from "@/app/providers/initializers";
import { parseVideoUrl } from "@/shared/lib/video-embed";
import { normalizePocketnetImageUrl } from "@/shared/lib/image-url";
import { usePostScores } from "../model/use-post-scores";
import { usePostBoost } from "../model/use-post-boost";
import { useToast } from "@/shared/lib/use-toast";
import VideoPlayer from "./VideoPlayer.vue";
import StarRating from "./StarRating.vue";
import PostPlayerModal from "./PostPlayerModal.vue";
import CommentPreview from "./CommentPreview.vue";
import PostImageGallery from "./PostImageGallery.vue";
import { renderArticleText } from "@/shared/lib/article-blocks";
import { parseTextLinks, truncateLinkSegments } from "@/shared/lib/linkify";
import { openExternalUrl } from "@/shared/lib/open-external-url";
import { toBastyonPostHttpsUrl } from "@/shared/lib/bastyon-link";
import { withTimeout } from "@/shared/lib/with-timeout";
import { useChatStore } from "@/entities/chat";
import DonateModal from "@/features/wallet/ui/DonateModal.vue";
import { isPkoinWalletEnabled } from "@/shared/lib/platform";

// Bound the skeleton: on slow networks (Tor) loadPost can hang indefinitely and
// the skeleton reads as an eternal spinner (WEE-70). After this many ms we drop
// to an error state with a retry button instead.
const POST_LOAD_TIMEOUT_MS = 15_000;

interface Props {
  txid: string;
  isOwn: boolean;
  initialCommentId?: string;
  /** Nested inside another card (repost original): full width, no outer margin. */
  embedded?: boolean;
}

const props = defineProps<Props>();
const { t } = useI18n();
const authStore = useAuthStore();
const { toast } = useToast();

// Post scores — interactive voting from card
const { myScore, averageScore, totalVotes, hasVoted, submitting, load: loadScores, submitVote } = usePostScores(props.txid);

// Boost
const { showDonateModal, boostAddress, boostRoomId, openBoost, closeBoost } = usePostBoost();

// Open user profile (provided by ChatWindow)
const openUserProfile = inject<((address: string) => void) | null>("openUserProfile", null);

// Try sync cache first — avoids skeleton flash for prefetched posts
const cached = authStore.getCachedPost(props.txid);
const post = ref<BastyonPostData | null>(cached);
const loading = ref(!cached);
const error = ref(false);
const authorName = ref("");
const authorImage = ref("");
const authorReputation = ref<number | null>(null);
const chatStore = useChatStore();
const showModal = ref(false);

const videoInfo = computed(() => post.value?.url ? parseVideoUrl(post.value.url) : null);
const isArticle = computed(() => post.value?.settings?.v === "a");

const images = computed(() =>
  (post.value?.images ?? []).map((img) => normalizePocketnetImageUrl(img)).filter(Boolean),
);
const firstImage = computed(() => images.value[0] ?? null);
const showGallery = ref(false);

/** Plain-text preview that handles both Editor.js JSON (articles) and plain
 *  messages, split into text/link segments. Truncated after linkifying so a
 *  cut-off link still points at its full URL. */
const messageSegments = computed(() => {
  const raw = post.value?.message ?? "";
  if (!raw) return [];
  return truncateLinkSegments(parseTextLinks(renderArticleText(raw)), 200);
});

const authorAvatarError = ref(false);
const authorAvatarUrl = computed(() => normalizePocketnetImageUrl(authorImage.value));

const formattedReputation = computed(() => {
  if (authorReputation.value == null) return "";
  const rep = authorReputation.value;
  if (rep >= 1000) return (rep / 1000).toFixed(1) + "K";
  return rep.toFixed(0);
});

const postDate = computed(() => {
  if (!post.value?.time) return "";
  const date = new Date(post.value.time * 1000);
  return date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
});

const visibleTags = computed(() => {
  if (!post.value?.tags?.length) return [];
  return post.value.tags.slice(0, 5);
});

const postUrl = computed(() => toBastyonPostHttpsUrl(props.txid));

/** Card frame; a nested repost card fills its parent instead of the fixed bubble width. */
const frameClass = computed(() =>
  props.embedded ? "w-full rounded-xl" : "my-1.5 w-[20rem] max-w-full rounded-2xl sm:w-[28rem]",
);
const isOwnPost = computed(() => post.value?.address === authStore.address);

const hasOwnContent = computed(() =>
  !!(post.value?.caption || messageSegments.value.length || firstImage.value || videoInfo.value),
);

/** WEE-101: a repost wrapper whose original txid could not be resolved has no
 *  renderable content of its own — show a link fallback instead of a bare card. */
const isUnresolvedRepost = computed(() =>
  !!post.value?.repostUnresolved && !post.value.repost && !hasOwnContent.value,
);

/** WEE-101: a repost wrapper with no content of its own renders as
 *  "header + nested original" — its own rating row and open button would
 *  duplicate the nested card's controls and open an empty modal. */
const isBareRepostWrapper = computed(() =>
  !!post.value?.repost && !hasOwnContent.value,
);

async function loadAuthor(data: BastyonPostData) {
  if (!data.address) return;
  await authStore.loadUsersInfo([data.address]);
  const user = authStore.getBastyonUserData(data.address);
  if (user) {
    authorName.value = user.name || data.address.slice(0, 10);
    authorImage.value = user.image || "";
    authorReputation.value = user.reputation ?? null;
  } else {
    authorName.value = data.address.slice(0, 10);
  }
}

function onVote(value: number) {
  if (submitVote(value)) {
    toast(t("postPlayer.rated"), "success");
  }
}

function onLinkClick(href: string) {
  void openExternalUrl(href);
}

function onShare() {
  chatStore.initPostForward(
    postUrl.value,
    authorName.value || undefined,
  );
}

function onBoost() {
  if (post.value?.address) {
    openBoost(post.value.address);
  }
}

function onAuthorClick() {
  if (post.value?.address && openUserProfile) {
    openUserProfile(post.value.address);
  }
}

async function loadPostData() {
  loading.value = true;
  error.value = false;
  try {
    let data = post.value;
    if (!data) {
      data = await withTimeout(authStore.loadPost(props.txid), POST_LOAD_TIMEOUT_MS, "loadPost");
      if (!data) { error.value = true; return; }
      post.value = data;
    }
    await loadAuthor(data);
    loadScores().catch(() => {});
  } catch {
    error.value = true;
  } finally {
    loading.value = false;
  }
}

function onRetry() {
  loadPostData();
}

onMounted(loadPostData);
</script>

<template>
  <!-- Loading skeleton — matches loaded card dimensions to prevent layout shift -->
  <div
    v-if="loading"
    class="post-card overflow-hidden border"
    :class="[frameClass, isOwn ? 'border-white/10 bg-white/10' : 'border-neutral-grad-1/50 bg-background-total-theme']"
  >
    <!-- Author skeleton -->
    <div class="flex items-center gap-2 p-3 pb-2 sm:gap-3 sm:p-4 sm:pb-3">
      <div class="h-10 w-10 shrink-0 animate-pulse rounded-full bg-neutral-grad-2 sm:h-12 sm:w-12" />
      <div class="flex min-w-0 flex-col gap-1.5">
        <div class="h-4 w-24 animate-pulse rounded bg-neutral-grad-2 sm:w-28" />
        <div class="h-3 w-16 animate-pulse rounded bg-neutral-grad-2 sm:w-20" />
      </div>
    </div>
    <!-- Media skeleton — h-64 matches max-h-64 on loaded images -->
    <div class="h-64 w-full animate-pulse bg-neutral-grad-2" />
    <!-- Content skeleton -->
    <div class="flex flex-col gap-1.5 px-3 pt-2 sm:gap-2 sm:px-4 sm:pt-3">
      <div class="h-4 w-3/4 animate-pulse rounded bg-neutral-grad-2 sm:h-5" />
      <div class="h-3.5 w-full animate-pulse rounded bg-neutral-grad-2 sm:h-4" />
      <div class="h-3.5 w-2/3 animate-pulse rounded bg-neutral-grad-2 sm:h-4" />
    </div>
    <!-- Rating skeleton -->
    <div class="flex items-center gap-2 px-3 py-3 sm:gap-3 sm:px-4 sm:py-4">
      <div class="flex gap-0.5">
        <div v-for="i in 5" :key="i" class="h-4 w-4 animate-pulse rounded bg-neutral-grad-2 sm:h-5 sm:w-5" />
      </div>
      <div class="h-3 w-8 animate-pulse rounded bg-neutral-grad-2" />
    </div>
    <!-- Button skeleton -->
    <div class="px-3 pb-3 sm:px-4 sm:pb-4">
      <div class="h-9 w-full animate-pulse rounded-xl bg-neutral-grad-2 sm:h-10" />
    </div>
  </div>

  <!-- Error / unresolved repost — retry can't fix an unresolved repost, so it's link-only -->
  <div v-else-if="error || isUnresolvedRepost" class="flex items-center gap-3 py-1">
    <a
      :href="postUrl"
      target="_blank"
      rel="noopener noreferrer"
      class="underline hover:no-underline"
      :class="isOwn ? 'text-chat-link-own' : 'text-color-txt-ac'"
      @click.stop.prevent="onLinkClick(postUrl)"
    >{{ t(isUnresolvedRepost ? "post.openOriginal" : "post.notFound") }}</a>
    <button
      v-if="!isUnresolvedRepost"
      class="rounded-lg border border-neutral-grad-1/50 px-2.5 py-1 text-xs font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
      @click.stop="onRetry"
    >{{ t("post.retry") }}</button>
  </div>

  <!-- Post card -->
  <div
    v-else-if="post"
    class="post-card overflow-hidden border"
    :class="[frameClass, isOwn ? 'border-white/10 bg-white/[0.08]' : 'border-neutral-grad-1/50 bg-background-total-theme']"
  >
    <!-- Author header — clickable to open profile -->
    <div
      class="flex cursor-pointer items-center gap-2 p-3 pb-2 sm:gap-3 sm:p-4 sm:pb-3"
      @click.stop="onAuthorClick"
    >
      <!-- Avatar -->
      <img
        v-if="authorAvatarUrl && !authorAvatarError"
        :src="authorAvatarUrl"
        alt=""
        class="h-10 w-10 shrink-0 rounded-full object-cover sm:h-12 sm:w-12"
        @error="authorAvatarError = true"
      />
      <div
        v-else
        class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-base font-bold sm:h-12 sm:w-12 sm:text-lg"
        :class="isOwn ? 'bg-white/20 text-white' : 'bg-color-bg-ac/20 text-color-bg-ac'"
      >
        <template v-if="authorName">{{ authorName.charAt(0).toUpperCase() }}</template>
        <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
      </div>

      <div class="flex min-w-0 flex-col">
        <div class="flex items-baseline gap-1">
          <span class="truncate text-sm font-bold sm:text-base" :class="isOwn ? 'text-white' : 'text-text-color'">
            {{ authorName }}
          </span>
          <sup
            v-if="formattedReputation"
            class="text-[10px] font-medium"
            :class="isOwn ? 'text-white/50' : 'text-text-on-main-bg-color'"
          >{{ formattedReputation }}</sup>
        </div>
        <span v-if="postDate" class="text-[11px] sm:text-xs" :class="isOwn ? 'text-white/50' : 'text-text-on-main-bg-color'">
          {{ postDate }}
        </span>
      </div>
    </div>

    <!-- Video preview — tapping it opens the post modal, where the video plays
         (all platforms; an in-feed player locked feed scroll, WEE-74). -->
    <VideoPlayer v-if="videoInfo" :url="post.url" inline @expand="showModal = true" />

    <!-- Image — tap opens the gallery with all of the post's images -->
    <div
      v-else-if="firstImage"
      class="relative cursor-pointer"
      data-testid="post-card-image"
      @click.stop="showGallery = true"
    >
      <img
        :src="firstImage"
        alt=""
        class="max-h-64 w-full object-cover"
        loading="lazy"
      />
      <div
        v-if="images.length > 1"
        class="absolute right-2 top-2 flex items-center gap-1 rounded-full bg-black/50 px-2 py-0.5 text-xs font-medium text-white"
        :aria-label="t('postPlayer.imageCount', { count: images.length })"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" />
        </svg>
        {{ images.length }}
      </div>
    </div>

    <!-- Content section -->
    <div class="flex flex-col gap-1.5 px-3 pt-2 sm:gap-2 sm:px-4 sm:pt-3">
      <!-- Caption -->
      <div
        v-if="post.caption"
        class="select-text text-sm font-semibold leading-snug sm:text-base"
        :class="isOwn ? 'text-white' : 'text-text-color'"
      >{{ post.caption }}</div>

      <!-- Message -->
      <div
        v-if="messageSegments.length"
        class="select-text break-words text-xs leading-relaxed sm:text-[13px]"
        :class="isOwn ? 'text-white/80' : 'text-text-color/80'"
      ><template v-for="(seg, i) in messageSegments" :key="i"><a
        v-if="seg.type === 'link'"
        :href="seg.href"
        target="_blank"
        rel="noopener noreferrer"
        class="break-all underline hover:no-underline"
        :class="isOwn ? 'text-white' : 'text-color-txt-ac'"
        @click.stop.prevent="onLinkClick(seg.href)"
      >{{ seg.content }}</a><template v-else>{{ seg.content }}</template></template></div>

      <!-- Tags -->
      <div v-if="visibleTags.length" class="flex flex-wrap gap-1">
        <span
          v-for="tag in visibleTags"
          :key="tag"
          class="rounded-full px-2 py-0.5 text-[10px] font-medium sm:px-2.5 sm:py-1 sm:text-xs"
          :class="isOwn ? 'bg-white/10 text-white/70' : 'bg-neutral-grad-0 text-text-color/80'"
        >#{{ tag }}</span>
      </div>

      <!-- Repost (shared post): the original's own card is the only frame -->
      <div v-if="post.repost" class="mt-1" :class="isBareRepostWrapper ? 'mb-3' : ''">
        <PostCard :txid="post.repost.txid" :is-own="isOwn" embedded />
      </div>

      <!-- Shared comment link (…&commentid=): the comment under the post -->
      <CommentPreview
        v-if="props.initialCommentId"
        :comment-id="props.initialCommentId"
        :is-own="isOwn"
        @open="showModal = true"
      />
    </div>

    <!-- Rating + actions row — hidden for a bare repost wrapper, whose only
         content is the nested original card with its own controls -->
    <div v-if="!isBareRepostWrapper" class="flex items-center gap-2 px-3 py-3 sm:gap-3 sm:px-4 sm:py-4" @click.stop @pointerdown.stop @touchstart.stop>
      <!-- Interactive star rating -->
      <StarRating
        :model-value="myScore"
        :average="averageScore"
        :total-votes="totalVotes"
        :readonly="hasVoted"
        :submitting="submitting"
        @update:model-value="onVote"
      />

      <!-- Votes count badge -->
      <div
        v-if="totalVotes > 0"
        class="flex items-center gap-1 rounded-full border px-2.5 py-1"
        :class="isOwn ? 'border-white/20 text-white/60' : 'border-neutral-grad-1 text-text-on-main-bg-color'"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
        </svg>
        <span class="text-xs font-medium">{{ totalVotes }}</span>
      </div>

      <div class="flex-1" />

      <!-- Share -->
      <button
        :aria-label="t('postPlayer.share')"
        class="flex h-8 w-8 items-center justify-center rounded-full transition-colors"
        :class="isOwn ? 'text-white/50 hover:bg-white/10 hover:text-white/80' : 'text-text-on-main-bg-color hover:bg-neutral-grad-0 hover:text-text-color'"
        @click.stop="onShare"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
          <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" /><line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
        </svg>
      </button>

      <!-- Boost (sends PKOIN — off on iOS) -->
      <button
        v-if="!isOwnPost && isPkoinWalletEnabled"
        :aria-label="t('postPlayer.boost')"
        class="flex h-8 w-8 items-center justify-center rounded-full transition-colors"
        :class="isOwn ? 'text-white/50 hover:bg-white/10 hover:text-white/80' : 'text-color-star-yellow hover:bg-color-star-yellow/10'"
        @click.stop="onBoost"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none">
          <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
        </svg>
      </button>
    </div>

    <!-- Open button — opening the empty wrapper shows a blank modal, so a
         bare repost wrapper defers to the nested card's own open button -->
    <div v-if="!isBareRepostWrapper" class="px-3 pb-3 sm:px-4 sm:pb-4">
      <button
        class="w-full rounded-xl py-2 text-xs font-semibold text-white transition-colors sm:py-2.5 sm:text-sm"
        :class="isOwn ? 'bg-white/20 hover:bg-white/30' : 'bg-color-bg-ac hover:bg-color-bg-ac-1'"
        @click.stop="showModal = true"
      >
        {{ t(props.initialCommentId ? "postPlayer.goToComment" : "postPlayer.openPost") }}
      </button>
    </div>
  </div>

  <!-- Modal -->
  <PostPlayerModal
    v-if="showModal && post"
    :post="post"
    :author-name="authorName"
    :author-avatar-url="authorAvatarUrl"
    :initial-comment-id="props.initialCommentId"
    @close="showModal = false"
  />

  <PostImageGallery
    v-if="showGallery && images.length"
    :images="images"
    @close="showGallery = false"
  />

  <!-- Donate modal for boost -->
  <DonateModal
    :show="showDonateModal"
    :receiver-address="boostAddress"
    :receiver-name="authorName"
    :room-id="boostRoomId"
    @close="closeBoost"
  />
</template>
