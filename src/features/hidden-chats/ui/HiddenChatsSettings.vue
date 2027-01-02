<script setup lang="ts">
/** The settings of the folder, shown inside it: whoever sees them has entered the PIN. */
import {
  CODE_MAX_LENGTH,
  CODE_MIN_LENGTH,
  CODE_PREFIX,
  changeHiddenFolder,
  hiddenFolderSettings,
  type HiddenNotifications,
} from "@/shared/lib/hidden-chats";
import Modal from "@/shared/ui/modal/Modal.vue";
import { RadioList } from "@/shared/ui/radio-list";
import { SettingsSection } from "@/shared/ui/settings-section";

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();

const NOTIFICATIONS: readonly { value: HiddenNotifications; label: string }[] = [
  { value: "hidden", label: t("pin.notificationsHidden") },
  { value: "none", label: t("pin.notificationsNone") },
];

const typed = ref(hiddenFolderSettings.value.code ?? "");
const saveRef = ref<HTMLButtonElement>();
/** Said under the field: a toast would be behind this window. */
const error = ref("");
const isSaved = ref(false);
watch(typed, () => { isSaved.value = false; });

function saveCode(): void {
  const text = typed.value.trim();
  error.value = "";
  if (!text.startsWith(CODE_PREFIX)) error.value = t("hiddenChats.codeStart", { sign: CODE_PREFIX });
  else if (text.length < CODE_MIN_LENGTH) error.value = t("hiddenChats.codeShort", { n: CODE_MIN_LENGTH });
  if (error.value) return;
  changeHiddenFolder({ code: text });
  isSaved.value = true;
}

function removeCode(): void {
  changeHiddenFolder({ code: null });
  typed.value = error.value = "";
  saveRef.value?.focus(); // the button that had it goes
}
</script>

<template>
  <Modal show :aria-label="t('hiddenChats.settings')" @close="emit('close')">
    <div class="space-y-6" data-testid="hidden-chats-settings">
      <h2 class="pr-8 text-lg font-semibold text-text-color">{{ t("hiddenChats.settings") }}</h2>

      <SettingsSection :title="t('hiddenChats.notifications')">
        <RadioList
          name="hidden-chats-notifications"
          :label="t('hiddenChats.notifications')"
          :options="NOTIFICATIONS"
          :model-value="hiddenFolderSettings.notifications"
          @update:model-value="changeHiddenFolder({ notifications: $event })"
        />
      </SettingsSection>

      <SettingsSection :title="t('hiddenChats.code')" :description="t('hiddenChats.codeDesc')">
        <form class="space-y-3" @submit.prevent="saveCode">
          <input
            v-model="typed"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            :maxlength="CODE_MAX_LENGTH"
            :placeholder="t('hiddenChats.codeExample')"
            :aria-label="t('hiddenChats.code')"
            :aria-invalid="error ? 'true' : undefined"
            aria-describedby="hidden-chats-code-hint"
            class="h-12 w-full rounded-xl border border-neutral-grad-1 bg-background-secondary-theme px-4 text-base text-text-color outline-none placeholder:text-neutral-grad-2 focus:border-color-bg-ac"
            data-testid="hidden-code"
          />
          <p
            id="hidden-chats-code-hint"
            class="text-xs"
            :class="error ? 'text-color-bad' : 'text-text-on-main-bg-color'"
            :role="error ? 'alert' : 'status'"
          >
            {{ error || (isSaved ? t("hiddenChats.codeSaved") : t("hiddenChats.codeHint", { sign: CODE_PREFIX, n: CODE_MIN_LENGTH })) }}
          </p>
          <div class="flex flex-wrap gap-2">
            <button
              ref="saveRef"
              type="submit"
              class="min-h-tap flex-1 rounded-xl bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color transition-opacity hover:opacity-90"
              data-testid="hidden-code-save"
            >
              {{ t("hiddenChats.codeSave") }}
            </button>
            <button
              v-if="hiddenFolderSettings.code !== null"
              type="button"
              class="min-h-tap flex-1 rounded-xl border border-neutral-grad-0 px-4 py-2.5 text-sm font-medium text-color-bad transition-colors hover:bg-neutral-grad-0"
              data-testid="hidden-code-remove"
              @click="removeCode"
            >
              {{ t("hiddenChats.codeRemove") }}
            </button>
          </div>
        </form>
      </SettingsSection>

      <p class="text-xs leading-relaxed text-text-on-main-bg-color">{{ t("hiddenChats.onlyHere") }}</p>
    </div>
  </Modal>
</template>
