<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { toDataURL } from "qrcode";
import { buildInviteUrl } from "@/shared/lib/invite-link";
import { copyToClipboard } from "@/shared/lib/share-link";
import { useI18n } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import Modal from "@/shared/ui/modal/Modal.vue";

const props = defineProps<{ address: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const { toast } = useToast();
const link = computed(() => buildInviteUrl(props.address));
const image = ref("");
const hasError = ref(false);

// The QR contains only the public invite URL and is generated on the device.
onMounted(async () => {
  try {
    image.value = await toDataURL(link.value, {
      width: 280, margin: 4, errorCorrectionLevel: "M",
      color: { dark: "#000000", light: "#ffffff" },
    });
  } catch {
    hasError.value = true;
  }
});

const handleCopy = async () => {
  try {
    await copyToClipboard(link.value);
    toast(t("share.linkCopied"), "success");
  } catch {
    toast(t("share.copyFailed"), "error");
  }
};
</script>

<template>
  <Modal :show="true" :aria-label="t('profile.shareQr')" initial-focus="dialog" @close="emit('close')">
    <div class="flex flex-col items-center gap-4">
      <h2 class="text-lg font-semibold text-text-color">{{ t("profile.shareQr") }}</h2>
      <p class="text-center text-sm text-text-on-main-bg-color">{{ t("profile.shareQrHint") }}</p>
      <img v-if="image" :src="image" :alt="t('profile.shareQr')" width="280" height="280" class="h-auto w-full max-w-[280px] rounded-lg" />
      <p v-if="hasError" role="alert" class="text-sm text-color-bad">{{ t("profile.shareQrError") }}</p>
      <input :value="link" readonly :aria-label="t('invite.copyLink')" class="w-full rounded-lg border border-neutral-grad-0 bg-background-secondary-theme p-2 text-sm text-text-color" @focus="($event.target as HTMLInputElement).select()" />
      <button type="button" class="w-full rounded-lg bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color" @click="handleCopy">
        {{ t("invite.copyLink") }}
      </button>
    </div>
  </Modal>
</template>
