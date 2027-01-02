<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useCallStore } from "@/entities/call";
import { useI18n, type TranslationKey } from "@/shared/lib/i18n";
import { isAndroid, isNative } from "@/shared/lib/platform";
import { PushData } from "@/shared/lib/push/push-data-plugin";
import Button from "@/shared/ui/button/Button.vue";
import Spinner from "@/shared/ui/spinner/Spinner.vue";
import { readPicture } from "../lib/code-reader";
import { useIsVisible } from "../model/use-is-visible";
import { useScanner, type ScannerState } from "../model/use-scanner";
import QrScreen from "./QrScreen.vue";
import RoundButton from "./RoundButton.vue";

/** What it reads goes to the owner as text; what it is and what happens then is not
 *  decided here. The camera runs only while this screen is in view. */
const emit = defineEmits<{ back: []; myCode: []; look: [text: string | null]; picture: [text: string] }>();

const { t } = useI18n();
const callStore = useCallStore();
const video = ref<HTMLVideoElement>();
const fileInput = ref<HTMLInputElement>();
const isReading = ref(false);
const pictureError = ref<TranslationKey | null>(null);

const { state, isMirrored, hasLight, isLightOn, start, stop, switchLight } = useScanner(video, (text) => emit("look", text));

/** Two users of one camera do not get on. The call has it, also when it is small. */
const isInCall = computed(() => callStore.isInCall);
const isVisible = useIsVisible();
const isWanted = computed(() => isVisible.value && !isInCall.value && !isReading.value);
watch(isWanted, (wanted) => { if (wanted) void start(); else stop(); });
onMounted(() => { if (isWanted.value) void start(); });

const PROBLEMS: Partial<Record<ScannerState, { title: TranslationKey; text: TranslationKey }>> = {
  blocked: { title: "scanner.blocked", text: isNative ? "scanner.blockedInApp" : "scanner.blockedInBrowser" },
  missing: { title: "scanner.missing", text: "scanner.missingHint" },
  busy: { title: "scanner.busy", text: "scanner.busyHint" },
  unsupported: { title: "scanner.unsupported", text: "scanner.unsupportedHint" },
};
const problem = computed(() =>
  isInCall.value ? { title: "scanner.inCall" as const, text: "scanner.inCallHint" as const } : PROBLEMS[state.value] ?? null);
const canRetry = computed(() => !isInCall.value && ["blocked", "missing", "busy"].includes(state.value));

const handleFile = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || isReading.value) return;
  isReading.value = true;
  pictureError.value = null;
  const text = await readPicture(file).catch(() => null);
  isReading.value = false;
  if (text === null) pictureError.value = "scanner.noCode";
  else emit("picture", text);
};

const openSettings = () => {
  PushData.openAppSettings().catch((e) => console.warn("[qr-scanner] settings not opened:", e));
};

/** For whoever does not see the picture. */
const announcement = computed(() => {
  if (isReading.value) return t("scanner.reading");
  if (problem.value) return `${t(problem.value.title)}. ${t(problem.value.text)}`;
  return state.value === "on" ? `${t("scanner.on")} ${t("scanner.hint")}` : t("scanner.starting");
});
</script>

<template>
  <QrScreen :title="t('scanner.title')" is-camera @back="emit('back')">
    <template #backdrop>
      <video
        ref="video"
        muted
        playsinline
        aria-hidden="true"
        class="absolute inset-0 h-full w-full object-cover"
        :class="{ 'invisible': state !== 'on', '-scale-x-100': isMirrored }"
      />
      <div v-if="state === 'on'" class="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden="true">
        <svg viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" class="aspect-square w-[70%] max-w-[50vh] rounded-[10%] shadow-[0_0_0_100vmax_rgba(0,0,0,0.6)]">
          <path d="M2 24V12A10 10 0 0 1 12 2h12M76 2h12a10 10 0 0 1 10 10v12M98 76v12a10 10 0 0 1-10 10H76M24 98H12A10 10 0 0 1 2 88V76" />
        </svg>
      </div>
    </template>

    <p role="status" class="sr-only">{{ announcement }}</p>
    <p v-if="pictureError" role="alert" class="mx-auto mt-4 max-w-[90%] rounded-xl bg-white px-4 py-2 text-center text-sm text-black">{{ t(pictureError) }}</p>
    <p v-else-if="state === 'on'" class="mx-auto max-w-[90%] pt-4 text-center text-sm leading-relaxed low:hidden" aria-hidden="true">{{ t("scanner.hint") }}</p>

    <!-- On a phone held sideways the buttons are beside the frame. -->
    <div class="flex flex-1 flex-col low:flex-row">
      <div class="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-4 text-center">
        <template v-if="isReading">
          <Spinner size="md" />
          <p class="text-sm">{{ t("scanner.reading") }}</p>
        </template>
        <template v-else-if="problem">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="shrink-0 low:hidden">
            <path d="M9.5 5h5L16 7h3a2 2 0 0 1 2 2v9M17 19H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2M3 3l18 18M9.5 11.5a3.5 3.5 0 0 0 4.5 4.6" />
          </svg>
          <h2 class="text-lg font-semibold">{{ t(problem.title) }}</h2>
          <p class="text-sm leading-relaxed text-white/80">{{ t(problem.text) }}</p>
          <div v-if="canRetry" class="flex flex-wrap justify-center gap-2 pt-2">
            <Button @click="start">{{ t("pairing.tryAgain") }}</Button>
            <Button v-if="state === 'blocked' && isAndroid" variant="secondary" @click="openSettings">{{ t("scanner.openSettings") }}</Button>
          </div>
        </template>
        <Spinner v-else-if="state !== 'on'" size="md" />
      </div>

      <div class="flex shrink-0 justify-center gap-6 px-4 pb-6 pt-2 low:flex-col low:gap-2 low:px-1 low:pb-2">
        <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="handleFile">
        <RoundButton :label="t('scanner.gallery')" :disabled="isReading" @click="fileInput?.click()">
          <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" />
        </RoundButton>
        <RoundButton v-if="hasLight" :label="t('scanner.light')" :is-pressed="isLightOn" @click="switchLight">
          <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
        </RoundButton>
        <RoundButton :label="t('qrConnect.myCode')" @click="emit('myCode')">
          <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4v4h-7v-4M21 14v.01" />
        </RoundButton>
      </div>
    </div>
  </QrScreen>
</template>
