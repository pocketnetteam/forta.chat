<script setup lang="ts">
/** Before the first PIN: for every account the user shows that its key is saved
 *  somewhere else. Without it a forgotten PIN would cost the account. */
import { useAuthStore } from "@/entities/auth";
import { useUserStore } from "@/entities/user/model";
import { copyToClipboard } from "@/shared/lib/share-link";
import { useToast } from "@/shared/lib/use-toast";
import Avatar from "@/shared/ui/avatar/Avatar.vue";
import { provesSavedKey } from "../lib/key-check";

const emit = defineEmits<{ done: [] }>();
const { t } = useI18n();
const { toast } = useToast();
const authStore = useAuthStore();
const userStore = useUserStore();
const titleId = useId();

// A fixed list: an account added in another tab meanwhile does not move it.
const accounts = authStore.sessions.map(({ address, privateKey }) => ({ address, privateKey }));
const index = ref(0);
const typed = ref("");
const isWrong = ref(false);
const isShown = ref(false);
const fieldRef = ref<HTMLInputElement>();

const account = computed(() => accounts[index.value]);
const name = computed(() => userStore.getUser(account.value.address)?.name || account.value.address);

function submit(): void {
  if (!provesSavedKey(typed.value, account.value)) {
    isWrong.value = true;
    return;
  }
  typed.value = "";
  isShown.value = false;
  if (index.value + 1 < accounts.length) {
    index.value++;
    fieldRef.value?.focus();
  } else {
    emit("done");
  }
}

async function copy(): Promise<void> {
  try {
    await copyToClipboard(account.value.privateKey);
    toast(t("chatInfo.copied"), "success");
  } catch {
    toast(t("chat.copyFailed"), "error");
  }
}
</script>

<template>
  <form v-if="account" class="flex flex-col gap-4" data-testid="pin-key-check" @submit.prevent="submit">
    <div>
      <h2 :id="titleId" class="text-lg font-semibold text-text-color">{{ t("pin.keyTitle") }}</h2>
      <p class="mt-2 text-sm leading-relaxed text-text-on-main-bg-color">{{ t("pin.keyText") }}</p>
    </div>

    <div class="flex items-center gap-3 rounded-xl bg-background-secondary-theme p-3">
      <Avatar :src="userStore.getUser(account.address)?.image" :name="name" size="md" />
      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-medium text-text-color">{{ name }}</p>
        <p v-if="accounts.length > 1" class="text-xs text-text-on-main-bg-color">
          {{ t("pin.keyOf", { n: index + 1, total: accounts.length }) }}
        </p>
      </div>
    </div>

    <div v-if="isShown" class="flex flex-col gap-3 rounded-xl border border-neutral-grad-1 p-4">
      <p class="select-text break-all font-mono text-sm leading-6 text-text-color" data-testid="pin-key">
        {{ account.privateKey }}
      </p>
      <p class="text-[13px] leading-relaxed text-text-on-main-bg-color">{{ t("pin.keyShown") }}</p>
      <button
        type="button"
        class="min-h-tap rounded-xl bg-neutral-grad-0 px-4 text-sm font-medium text-text-color hover:bg-neutral-grad-1"
        @click="copy"
      >
        {{ t("settings.copyPrivateKey") }}
      </button>
    </div>
    <button
      v-else
      type="button"
      class="min-h-tap self-start rounded-lg text-left text-sm font-medium text-color-txt-ac"
      data-testid="pin-key-show"
      @click="isShown = true"
    >
      {{ t("pin.keyShow") }}
    </button>

    <div>
      <input
        ref="fieldRef"
        v-model="typed"
        type="text"
        name="forta-key-check"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        :placeholder="t('pin.keyPlaceholder')"
        :aria-label="t('pin.keyPlaceholder')"
        :aria-invalid="isWrong"
        class="h-12 w-full rounded-xl border bg-background-secondary-theme px-4 text-base text-text-color outline-none focus:border-color-bg-ac"
        :class="isWrong ? 'border-color-bad' : 'border-neutral-grad-1'"
        data-testid="pin-key-field"
        @input="isWrong = false"
      />
      <p v-if="isWrong" class="mt-1.5 text-sm text-color-bad" role="alert">{{ t("pin.keyWrong") }}</p>
    </div>

    <button
      type="submit"
      :disabled="!typed.trim()"
      class="min-h-tap rounded-xl bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color transition-opacity disabled:opacity-50"
      data-testid="pin-key-next"
    >
      {{ t("pin.next") }}
    </button>
  </form>
</template>
