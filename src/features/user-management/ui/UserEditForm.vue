<script setup lang="ts">
import { useAuthStore } from "@/entities/auth";
import { useUserStore } from "@/entities/user/model";
import { useLocaleStore } from "@/entities/locale";
import type { Locale } from "@/entities/locale";
import Avatar from "@/shared/ui/avatar/Avatar.vue";
import { fileToAvatarBase64, uploadImage } from "@/shared/lib/upload-image";
import { confirmPin } from "@/shared/lib/app-lock/pin-prompt";
import { useToast } from "@/shared/lib/use-toast";
import { AccountLoginQrModal } from "@/features/qr-login";
import { ShareProfileQrButton } from "@/features/user-profile";
import ShowPrivateKeyDialog from "./ShowPrivateKeyDialog.vue";

const authStore = useAuthStore();
const userStore = useUserStore();
const localeStore = useLocaleStore();
const { t } = useI18n();
const { toast } = useToast();

const showPrivateKeyDialog = ref(false);
const showLoginQr = ref(false);
/** The key as text or as a code. With a PIN, not for whoever just holds the unlocked device. */
const openKey = async (as: "text" | "qr"): Promise<void> => {
  if (!(await confirmPin(t("pin.enter")))) return;
  (as === "qr" ? showLoginQr : showPrivateKeyDialog).value = true;
};

// Start empty — we sync from userInfo via watch below. Initializing from
// authStore.userInfo at mount captures a snapshot that never updates when
// userInfo loads asynchronously (regression #19/#30/#63).
const form = ref({
  name: "",
  about: "",
  site: "",
  language: "",
});

const avatarUrl = ref("");
const avatarUploading = ref(false);
const avatarError = ref("");
const saveError = ref("");
const saveSuccess = ref(false);

// Tracks whether the user has started editing. When true, we MUST NOT
// overwrite `form` from a late-arriving userInfo — user input wins.
const userDirty = ref(false);
const onFormInput = () => {
  userDirty.value = true;
};

// Reactive sync: when userInfo arrives (or changes) after mount, populate
// the form — but only if the user hasn't started editing yet.
watch(
  () => authStore.userInfo,
  (info) => {
    if (!info) return;
    if (userDirty.value) return;
    form.value = {
      name: info.name ?? "",
      about: info.about ?? "",
      site: info.site ?? "",
      language: info.language ?? "",
    };
    avatarUrl.value = info.image ?? "";
  },
  { immediate: true },
);

// After a successful save (editing flag toggled off with no error), drop
// the dirty flag so the next userInfo refresh can re-populate.
watch(
  () => authStore.isEditingUserData,
  (now, prev) => {
    if (prev && !now && !saveError.value) {
      userDirty.value = false;
    }
  },
);

const aboutMaxLength = 140;
const aboutCount = computed(() => form.value.about.length);

const hasChanges = computed(() => {
  const info = authStore.userInfo;
  // When userInfo is not yet loaded (or broken registration) any non-empty
  // user input should count as a change so the user can actually save.
  if (!info) {
    return (
      form.value.name.trim().length > 0 ||
      form.value.about.trim().length > 0 ||
      form.value.site.trim().length > 0 ||
      form.value.language.trim().length > 0 ||
      avatarUrl.value.length > 0
    );
  }
  return (
    form.value.name !== (info.name ?? "") ||
    form.value.about !== (info.about ?? "") ||
    form.value.site !== (info.site ?? "") ||
    form.value.language !== (info.language ?? "") ||
    avatarUrl.value !== (info.image ?? "")
  );
});

const handleSave = async () => {
  saveError.value = "";
  // Safeguard: never send a base64 data URL to the blockchain — huge payload,
  // likely to bloat tx or fail. Wait for upload to finish or block the save.
  if (avatarUrl.value.startsWith("data:")) {
    saveError.value = t("profile.avatarError");
    return;
  }
  try {
    // When userInfo has not loaded yet (fresh registration / broken reg),
    // fall back to an empty profile shell so the user can still save — this
    // is the recovery path for users who would otherwise be stuck forever.
    const result = await authStore.editUserData({
      ...(authStore.userInfo ?? {
        address: authStore.address ?? "",
        name: "",
        about: "",
        site: "",
        language: "",
        image: "",
        addresses: [],
        ref: null,
        keys: [],
      }),
      name: form.value.name,
      about: form.value.about,
      site: form.value.site,
      language: form.value.language,
      image: avatarUrl.value,
    } as import("@/entities/auth/model/types").UserData);

    // editUserData may return a structured { success, reason } envelope from
    // app-initializer; surface a user-visible error if it did.
    if (
      result &&
      typeof result === "object" &&
      "success" in result &&
      (result as { success: boolean }).success === false
    ) {
      saveError.value = t("profile.saveFailed");
      // The inline error text is easy to miss on long forms (forta-bugs#281,
      // WEE-25) — surface a toast as well so the user gets immediate feedback.
      toast(t("profile.saveFailed"), "error");
      return;
    }

    // Update the user store cache so avatar/name reflect immediately
    if (authStore.address) {
      userStore.setUser(authStore.address, {
        address: authStore.address,
        name: form.value.name,
        about: form.value.about,
        image: avatarUrl.value,
        site: form.value.site,
        language: form.value.language,
      });
    }
    saveSuccess.value = true;
    setTimeout(() => (saveSuccess.value = false), 2000);
    // Toast in addition to the inline button state: profile save can run
    // for several seconds (long-running RPC, forta-bugs#281), and the user
    // may have scrolled away or switched apps — toast lands feedback even
    // when the button is off-screen.
    toast(t("profile.saved"), "success");
  } catch (err) {
    console.error("[UserEditForm] handleSave failed:", err);
    const message =
      err instanceof Error ? err.message : t("profile.saveFailed");
    saveError.value = message;
    toast(t("profile.saveFailed"), "error");
  }
};

// Avatar upload
const fileInput = ref<HTMLInputElement>();
const avatarRetrying = ref(false);
const handleAvatarClick = () => fileInput.value?.click();
const handleAvatarChange = async (e: Event) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  avatarError.value = "";
  avatarRetrying.value = false;
  try {
    // Always 200×200 before CDN upload — keeps profile avatars tiny and consistent.
    const base64 = await fileToAvatarBase64(file);
    avatarUrl.value = base64; // local preview
    avatarUploading.value = true;
    const url = await uploadImage(base64, {
      // Surface retries as a non-fatal hint so the user understands the
      // spinner isn't stuck — flaky cell connections often need 2 attempts
      // (forta-bugs#803).
      onRetry: () => { avatarRetrying.value = true; },
    });
    avatarUrl.value = url;
    userDirty.value = true;
  } catch (err) {
    const fallback = t("profile.avatarError");
    const msg = err instanceof Error && err.message ? err.message : fallback;
    avatarError.value = msg;
    toast(fallback, "error");
    avatarUrl.value = authStore.userInfo?.image ?? "";
  } finally {
    avatarUploading.value = false;
    avatarRetrying.value = false;
    // Reset file input so re-selecting same file triggers change
    if (fileInput.value) fileInput.value.value = "";
  }
};

const currentUser = computed(() =>
  authStore.address ? userStore.getUser(authStore.address) : undefined,
);

// Load user profile eagerly
watch(
  () => authStore.address,
  (addr) => { if (addr) userStore.loadUserIfMissing(addr); },
  { immediate: true },
);
</script>

<template>
  <div class="flex flex-col">
    <ShareProfileQrButton />
    <!-- Avatar section -->
    <div class="flex flex-col items-center pb-6 pt-2">
      <div class="group relative cursor-pointer" @click="handleAvatarClick">
        <Avatar
          :src="avatarUrl || currentUser?.image"
          :name="currentUser?.name || authStore.address || 'User'"
          size="xl"
        />
        <div
          class="absolute inset-0 flex items-center justify-center rounded-full bg-black/40 transition-opacity"
          :class="avatarUploading ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'"
        >
          <svg v-if="!avatarUploading" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
            <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z" />
            <circle cx="12" cy="13" r="4" />
          </svg>
          <Spinner v-else size="sm" class="text-white" />
        </div>
      </div>
      <p v-if="avatarRetrying && avatarUploading" class="mt-1 text-xs text-text-on-main-bg-color">{{ t('profile.avatarRetrying') }}</p>
      <p v-if="avatarError" class="mt-1 text-xs text-color-bad">{{ avatarError }}</p>
      <input
        ref="fileInput"
        type="file"
        accept="image/*"
        class="hidden"
        @change="handleAvatarChange"
      />
    </div>

    <!-- Form fields -->
    <form class="flex flex-col gap-5" @submit.prevent="handleSave">
      <!-- Name -->
      <div class="rounded-xl bg-background-secondary-theme px-4">
        <div class="flex items-center gap-3 border-b border-neutral-grad-0 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-text-on-main-bg-color">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
          </svg>
          <div class="flex-1">
            <label class="text-xs text-text-on-main-bg-color">{{ t("profile.name") }}</label>
            <input
              autocomplete="off"
              v-model="form.name"
              type="text"
              :placeholder="t('profile.displayName')"
              class="block w-full bg-transparent text-sm text-text-color outline-none placeholder:text-neutral-grad-2"
              @input="onFormInput"
            />
          </div>
        </div>
        <div class="flex items-start gap-3 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="mt-0.5 shrink-0 text-text-on-main-bg-color">
            <circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
          <div class="flex-1">
            <div class="flex items-center justify-between">
              <label class="text-xs text-text-on-main-bg-color">{{ t("profile.bio") }}</label>
              <span
                class="text-[10px]"
                :class="aboutCount > aboutMaxLength ? 'text-color-bad' : 'text-text-on-main-bg-color'"
              >{{ aboutCount }}/{{ aboutMaxLength }}</span>
            </div>
            <textarea
              autocomplete="off"
              v-model="form.about"
              :placeholder="t('profile.bioPlaceholder')"
              rows="2"
              :maxlength="aboutMaxLength"
              class="block w-full resize-none bg-transparent text-sm text-text-color outline-none placeholder:text-neutral-grad-2"
              @input="onFormInput"
            />
          </div>
        </div>
      </div>

      <!-- Additional info -->
      <div class="rounded-xl bg-background-secondary-theme px-4">
        <div class="flex items-center gap-3 border-b border-neutral-grad-0 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-text-on-main-bg-color">
            <circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
          <div class="flex-1">
            <label class="text-xs text-text-on-main-bg-color">{{ t("profile.website") }}</label>
            <input
              autocomplete="off"
              v-model="form.site"
              type="text"
              placeholder="https://..."
              class="block w-full bg-transparent text-sm text-text-color outline-none placeholder:text-neutral-grad-2"
              @input="onFormInput"
            />
          </div>
        </div>
        <div class="flex items-center gap-3 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-text-on-main-bg-color">
            <path d="M5 8l6 6" /><path d="M4 14l6 6" />
            <rect x="2" y="2" width="8" height="8" rx="2" /><path d="M14 4h6v6" /><path d="M14 10l6-6" />
          </svg>
          <div class="flex-1">
            <label class="text-xs text-text-on-main-bg-color">{{ t("profile.language") }}</label>
            <select
              :value="localeStore.locale"
              class="block w-full bg-transparent text-sm text-text-color outline-none"
              @change="localeStore.setLocale(($event.target as HTMLSelectElement).value as Locale)"
            >
              <option value="en">{{ t("locale.en") }}</option>
              <option value="ru">{{ t("locale.ru") }}</option>
            </select>
          </div>
        </div>
      </div>

      <!-- Address (read-only) -->
      <div v-if="authStore.address" class="rounded-xl bg-background-secondary-theme px-4">
        <div class="flex items-center gap-3 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-text-on-main-bg-color">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <div class="flex-1 min-w-0">
            <label class="text-xs text-text-on-main-bg-color">{{ t("profile.address") }}</label>
            <p class="break-all text-sm text-text-color/60">{{ authStore.address }}</p>
          </div>
        </div>
      </div>

      <!-- Show private key -->
      <button
        v-if="authStore.privateKey"
        type="button"
        class="flex w-full items-center justify-center gap-2 rounded-xl border border-neutral-grad-1 bg-background-secondary-theme px-4 py-3 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
        @click="openKey('text')"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-text-on-main-bg-color">
          <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4" />
        </svg>
        {{ t("settings.showPrivateKey") }}
      </button>

      <button
        v-if="authStore.privateKey"
        type="button"
        class="flex w-full items-center justify-center rounded-xl border border-neutral-grad-1 bg-background-secondary-theme px-4 py-3 text-sm font-medium text-text-color transition-colors hover:bg-neutral-grad-0"
        @click="openKey('qr')"
      >
        {{ t("qrLogin.showOnOtherDevice") }}
      </button>
      <AccountLoginQrModal v-if="showLoginQr" @close="showLoginQr = false" />

      <ShowPrivateKeyDialog
        :show="showPrivateKeyDialog"
        @close="showPrivateKeyDialog = false"
      />

      <!-- Save error (structured error from editUserData: timeout / network / rejected, or base64 guard) -->
      <p v-if="saveError" class="text-center text-xs text-color-bad">{{ saveError }}</p>

      <!-- Save button -->
      <button
        type="submit"
        :disabled="authStore.isEditingUserData || avatarUploading || !hasChanges"
        class="mx-auto flex h-11 w-full max-w-xs items-center justify-center rounded-xl text-sm font-semibold transition-all disabled:opacity-40"
        :class="saveSuccess
          ? 'bg-color-good text-white'
          : 'bg-color-bg-ac text-text-on-bg-ac-color hover:opacity-90'"
      >
        <template v-if="saveSuccess">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" class="mr-1.5">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          {{ t("profile.saved") }}
        </template>
        <template v-else-if="authStore.isEditingUserData">
          {{ t("profile.saving") }}
        </template>
        <template v-else>
          {{ t("profile.saveChanges") }}
        </template>
      </button>
    </form>
  </div>
</template>
