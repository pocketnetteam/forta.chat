<script setup lang="ts">
import { onMounted, onScopeDispose, ref, watch } from "vue";
import { toCanvas } from "qrcode";
import { useAuthStore } from "@/entities/auth";
import { createLoginQrPayload } from "@/entities/auth/lib/login-qr";
import { useI18n } from "@/shared/lib/i18n";
import Modal from "@/shared/ui/modal/Modal.vue";
import { useQrVisibility } from "@/features/qr-login/model/use-qr-visibility";

const emit = defineEmits<{ close: [] }>();
const authStore = useAuthStore();
const { t } = useI18n();
const canvas = ref<HTMLCanvasElement>();
const hasError = ref(false);
const isHidden = ref(false);

const clearQr = (): void => {
  isHidden.value = true;
  if (canvas.value) {
    canvas.value.width = 0;
    canvas.value.height = 0;
  }
};
const handleClose = (): void => {
  clearQr();
  emit("close");
};
useQrVisibility(handleClose);
watch(() => [authStore.address, authStore.privateKey], handleClose, { flush: "sync" });
onScopeDispose(clearQr);
onMounted(async () => {
  try {
    if (!canvas.value || !authStore.privateKey || document.hidden) {
      handleClose();
      return;
    }
    await toCanvas(canvas.value, createLoginQrPayload(authStore.privateKey), {
      width: 280, margin: 4, errorCorrectionLevel: "M",
      color: { dark: "#000000", light: "#ffffff" },
    });
    if (isHidden.value) clearQr();
  } catch {
    clearQr();
    hasError.value = true;
  }
});
</script>

<template>
  <Modal :show="true" :aria-label="t('qrLogin.title')" initial-focus="dialog" @close="handleClose">
    <div class="flex flex-col items-center gap-4">
      <h2 class="text-lg font-semibold text-text-color">{{ t("qrLogin.title") }}</h2>
      <p role="alert" class="rounded-lg bg-color-bad/10 p-3 text-sm font-medium text-color-bad">
        {{ t("qrLogin.warning") }}
      </p>
      <p class="text-sm text-text-on-main-bg-color">{{ t("qrLogin.showHint") }}</p>
      <canvas v-show="!isHidden" ref="canvas" role="img" :aria-label="t('qrLogin.codeLabel')" class="h-auto w-full max-w-[280px] rounded-lg" />
      <p v-if="hasError" role="alert" class="text-sm text-color-bad">{{ t("qrLogin.generateError") }}</p>
      <button type="button" class="w-full rounded-lg bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color" @click="handleClose">
        {{ t("common.close") }}
      </button>
    </div>
  </Modal>
</template>
