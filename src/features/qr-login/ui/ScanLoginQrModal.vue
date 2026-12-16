<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from "vue";
import QrScanner from "qr-scanner";
import { parseLoginQrPayload } from "@/entities/auth/lib/login-qr";
import { useI18n } from "@/shared/lib/i18n";
import Modal from "@/shared/ui/modal/Modal.vue";
import { useQrVisibility } from "@/features/qr-login/model/use-qr-visibility";

const emit = defineEmits<{ close: []; credential: [value: string] }>();
const { t } = useI18n();
const video = ref<HTMLVideoElement>();
const fileInput = ref<HTMLInputElement>();
const error = ref("");
const isStarting = ref(false);
const isCameraReady = ref(false);
const isReading = ref(false);
let scanner: QrScanner | undefined;
let isDisposed = false;
let hasAccepted = false;
let isCameraRequested = false;
let cameraRun = 0;

const stopCamera = (): void => {
  cameraRun++;
  isCameraRequested = false;
  // Release immediately; qr-scanner's ordinary stop delays track cleanup.
  const stream = video.value?.srcObject as MediaStream | null;
  stream?.getTracks().forEach((track) => track.stop());
  if (video.value) video.value.srcObject = null;
  scanner?.stop();
  isCameraReady.value = false;
};
const disposeScanner = (): void => {
  isDisposed = true;
  stopCamera();
  scanner?.destroy();
  scanner = undefined;
};
const handleClose = (): void => {
  disposeScanner();
  emit("close");
};
const handlePayload = async (payload: string): Promise<void> => {
  if (isDisposed || hasAccepted || isReading.value) return;
  const run = cameraRun;
  isReading.value = true;
  try {
    const credential = await parseLoginQrPayload(payload);
    if (isDisposed || hasAccepted || document.hidden || run !== cameraRun) return;
    hasAccepted = true;
    disposeScanner();
    emit("credential", credential);
    emit("close");
  } catch {
    if (!isDisposed) error.value = t("qrLogin.invalidCode");
  } finally {
    isReading.value = false;
  }
};
const startCamera = async (): Promise<void> => {
  if (!video.value || isDisposed || isStarting.value || isReading.value || hasAccepted || document.hidden) return;
  stopCamera();
  const run = cameraRun;
  isStarting.value = true;
  isCameraRequested = true;
  error.value = "";
  try {
    // Reuse the instance: a destroyed scanner's delayed pause must not stop a new stream.
    scanner ??= new QrScanner(video.value, (result) => {
      if (isCameraRequested) void handlePayload(result.data);
    }, { preferredCamera: "environment", maxScansPerSecond: 5, returnDetailedScanResult: true });
    await scanner.start();
    if (!isDisposed && run === cameraRun) isCameraReady.value = true;
  } catch {
    if (!isDisposed && run === cameraRun) {
      stopCamera();
      error.value = t("qrLogin.cameraError");
    }
  } finally {
    // A pending permission request must finish before another start is allowed.
    isStarting.value = false;
  }
};
const handleFile = async (event: Event): Promise<void> => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || isReading.value || isDisposed || hasAccepted) return;
  stopCamera();
  error.value = "";
  isReading.value = true;
  try {
    const result = await QrScanner.scanImage(file, { returnDetailedScanResult: true });
    isReading.value = false;
    await handlePayload(result.data);
  } catch {
    if (!isDisposed) error.value = t("qrLogin.imageError");
  } finally {
    isReading.value = false;
  }
};
useQrVisibility(stopCamera);
onMounted(startCamera);
onScopeDispose(disposeScanner);
</script>

<template>
  <Modal :show="true" :aria-label="t('qrLogin.scanTitle')" initial-focus="dialog" @close="handleClose">
    <div class="flex flex-col gap-4">
      <h2 class="text-lg font-semibold text-text-color">{{ t("qrLogin.scanTitle") }}</h2>
      <p class="text-sm text-text-on-main-bg-color">{{ t("qrLogin.scanHint") }}</p>
      <video ref="video" muted playsinline class="aspect-square w-full rounded-lg bg-black object-cover" :aria-label="t('qrLogin.cameraPreview')" />
      <p v-if="error" role="alert" class="text-sm text-color-bad">{{ error }}</p>
      <p v-if="isStarting || isReading" role="status" class="text-sm text-text-on-main-bg-color">{{ t("common.loading") }}</p>
      <button v-if="!isCameraReady" type="button" :disabled="isStarting || isReading" class="rounded-lg bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color disabled:opacity-50" @click="startCamera">
        {{ t("qrLogin.startCamera") }}
      </button>
      <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="handleFile" />
      <button type="button" :disabled="isReading" class="rounded-lg border border-neutral-grad-1 px-4 py-2.5 text-sm text-text-color disabled:opacity-50" @click="fileInput?.click()">
        {{ t("qrLogin.chooseImage") }}
      </button>
    </div>
  </Modal>
</template>
