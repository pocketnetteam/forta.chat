<script setup lang="ts">
import { computed, ref } from "vue";
import { useAuthStore } from "@/entities/auth";
import { UserAvatar, useUserStore } from "@/entities/user";
import { isCancelError } from "@/shared/lib/composables/use-native-share";
import { useI18n } from "@/shared/lib/i18n";
import { buildInviteUrl } from "@/shared/lib/invite-link";
import Button from "@/shared/ui/button/Button.vue";
import { drawCode, drawPicture, type DrawnCode } from "../lib/draw-code";
import { canShare, shareCode } from "../lib/share-code";
import CopyButton from "./CopyButton.vue";
import QrScreen from "./QrScreen.vue";

/** The person's own code: the invite link with the public address, nothing else. */
const props = defineProps<{ address: string }>();
const emit = defineEmits<{ back: []; scan: [] }>();

const { t } = useI18n();
const auth = useAuthStore();
const users = useUserStore();
const name = computed(() => users.getUser(props.address)?.name || auth.userInfo?.name || "");

const link = buildInviteUrl(props.address);
let code: DrawnCode | null = null;
try {
  code = drawCode(link);
} catch (e) {
  console.error("[qr-connect] code not drawn:", e);
}

const isSharing = ref(false);
const hasFailed = ref(false);
const handleShare = async () => {
  if (!code) return;
  isSharing.value = true;
  hasFailed.value = false;
  try {
    await shareCode(await drawPicture(code, name.value, props.address), `${t("invite.shareText")}\n${link}`);
  } catch (e) {
    hasFailed.value = !isCancelError(e) && (e as Error | null)?.name !== "AbortError";
    if (hasFailed.value) console.warn("[qr-connect] not shared:", e);
  }
  isSharing.value = false;
};
</script>

<template>
  <QrScreen :title="t('qrConnect.myCode')" @back="emit('back')">
    <!-- White in the dark theme too: many scanners do not read a light code on dark.
         All of it fits on a phone 640 high whose own bars take 72: without the code and
         the hint this screen needs 374, sideways 156 and a bar of 24. The hint is there
         where it fits as well. -->
    <div v-if="code" class="mx-auto mt-12 max-w-[300px] rounded-2xl bg-white px-2 pb-4 text-center text-black shadow-lg ring-1 ring-black/10 low:mt-1 low:pt-2">
      <div class="relative -top-10 -mb-8 low:hidden">
        <UserAvatar :address="address" size="xl" aria-hidden="true" class="mx-auto w-fit rounded-full ring-4 ring-white" />
      </div>
      <p v-if="name" dir="auto" class="truncate px-3 text-lg font-semibold">{{ name }}</p>
      <svg
        role="img"
        :aria-label="t('myCode.label')"
        :viewBox="`-4 -4 ${code.size + 8} ${code.size + 8}`"
        shape-rendering="crispEdges"
        fill="currentColor"
        class="mx-auto block aspect-square w-full max-w-[max(160px,min(33vh,100vh-446px))] low-wide:max-w-[calc(100vh-180px)]"
      >
        <path :d="code.path" />
      </svg>
      <p class="break-all px-3 font-mono text-[11px] leading-relaxed text-black/70 [text-wrap:balance]">{{ address }}</p>
    </div>
    <p v-else role="alert" class="py-6 text-center text-sm text-color-bad">{{ t("myCode.notDrawn") }}</p>
    <p class="pt-4 text-center text-sm leading-relaxed text-text-on-main-bg-color [@media(max-height:790px)]:hidden">{{ t("myCode.hint") }}</p>
    <p v-if="hasFailed" role="alert" class="pt-2 text-center text-sm text-color-bad">{{ t("myCode.shareFailed") }}</p>

    <template #footer>
      <div class="grid gap-2 low-wide:grid-cols-1" :class="{ 'grid-cols-2': code && canShare() }">
        <Button v-if="code && canShare()" size="lg" variant="secondary" :disabled="isSharing" @click="handleShare">{{ t("myCode.share") }}</Button>
        <CopyButton :text="link" :label="t('invite.copyLink')" />
      </div>
      <Button size="lg" @click="emit('scan')">{{ t("scanner.title") }}</Button>
    </template>
  </QrScreen>
</template>
