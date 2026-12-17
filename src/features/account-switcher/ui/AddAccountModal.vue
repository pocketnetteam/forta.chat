<script setup lang="ts">
import Modal from "@/shared/ui/modal/Modal.vue";
import { useAuthStore } from "@/entities/auth";
import { ScanLoginQrModal } from "@/features/qr-login";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";

const props = defineProps<{ show: boolean }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const authStore = useAuthStore();

const credential = ref("");
const error = ref<string | null>(null);
const loading = ref(false);
const isQrScannerOpen = ref(false);
useAndroidBackHandler("add-account-loading", 100, () => loading.value);

const handleSubmit = async (value = credential.value) => {
  if (!value.trim() || loading.value) return;
  loading.value = true;
  error.value = null;
  try {
    const result = await authStore.addAccount(value.trim());
    if (result.error) {
      error.value = result.error;
    } else {
      emit("close");
    }
  } catch (e) {
    error.value = String(e);
  } finally {
    loading.value = false;
  }
};

// Reset state when modal opens
watch(() => props.show, (val) => {
  isQrScannerOpen.value = false;
  credential.value = "";
  error.value = null;
  if (val) {
    loading.value = false;
  }
});
</script>

<template>
  <Modal :show="props.show && !isQrScannerOpen && !loading" :aria-label="t('settings.addAccount')" initial-focus="first-focusable" @close="!loading && emit('close')">
    <div class="flex flex-col gap-4">
      <h2 class="text-lg font-semibold text-text-color">
        {{ t("settings.addAccount") }}
      </h2>

      <!-- Form -->
      <form @submit.prevent="handleSubmit()" class="flex flex-col gap-3">
        <label class="text-sm text-text-on-main-bg-color">
          {{ t("auth.enterKeyOrMnemonic") }}
        </label>
        <textarea
          v-model="credential"
          :placeholder="t('auth.keyPlaceholder')"
          rows="3"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full resize-none rounded-lg border border-neutral-grad-0 bg-background-secondary-theme p-3 text-sm text-text-color outline-none transition-colors focus:border-color-bg-ac"
          :disabled="loading"
        />

        <!-- Error -->
        <p v-if="error" class="text-sm text-color-bad">
          {{ error }}
        </p>

        <!-- Submit -->
        <button
          type="submit"
          :disabled="!credential.trim() || loading"
          class="mt-1 w-full rounded-lg bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-white transition-opacity disabled:opacity-50"
        >
          {{ loading ? t("common.loading") : t("auth.login") }}
        </button>
        <button
          type="button"
          :disabled="loading"
          class="w-full rounded-lg border border-neutral-grad-1 px-4 py-2.5 text-sm text-text-color disabled:opacity-50"
          @click="isQrScannerOpen = true"
        >
          {{ t("qrLogin.signIn") }}
        </button>
      </form>
    </div>
  </Modal>
  <ScanLoginQrModal v-if="props.show && isQrScannerOpen" @credential="handleSubmit" @close="isQrScannerOpen = false" />
  <Teleport to="body">
    <div v-if="props.show && loading" role="status" aria-live="polite" class="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-3 bg-background-overlay">
      <span class="h-10 w-10 animate-spin rounded-full border-4 border-text-color border-t-transparent" aria-hidden="true" />
      <span class="text-sm text-text-color">{{ t("auth.signingIn") }}</span>
    </div>
  </Teleport>
</template>
