<script setup lang="ts">
import { computed } from "vue";
import { useAuthStore } from "@/entities/auth";
import { useChatStore } from "@/entities/chat";
import { UserAvatar, useUserStore } from "@/entities/user";
import { useConnectivity } from "@/shared/lib/connectivity";
import { useI18n, type TranslationKey } from "@/shared/lib/i18n";
import Button from "@/shared/ui/button/Button.vue";
import { useAccountLookup } from "../model/use-account-lookup";
import { usePersonChat } from "../model/use-person-chat";
import QrScreen from "./QrScreen.vue";

const props = defineProps<{ address: string }>();
const emit = defineEmits<{ back: []; openChat: [roomId: string] }>();

const { t } = useI18n();
const auth = useAuthStore();
const chatStore = useChatStore();
const users = useUserStore();
const { isOnline } = useConnectivity();
const account = useAccountLookup(props.address);
const { state, ask, unblock } = usePersonChat(props.address, account, (roomId) => emit("openChat", roomId));

const ownName = computed(() => users.getUser(props.address)?.name ?? "");
/** The name this person gave them, if any. */
const alias = computed(() => chatStore.getLocalAlias(props.address));
const isNobody = computed(() => account.value === "missing" || account.value === "deleted");

const note = computed<TranslationKey | null>(() => {
  if (state.hasFailed) return state.isBlocked ? "person.unblockFailed" : "person.failed";
  if (state.isBlocked) return "person.blocked";
  if (!isOnline.value) return state.isAsked ? "person.waitsForNetwork" : "pairing.noNetwork";
  if (account.value === "missing") return "pairing.accountMissing";
  if (account.value === "deleted") return "person.deleted";
  if (state.isAsked) return auth.matrixReady ? null : "pairing.chatServer";
  return account.value === "unavailable" ? "person.unavailable" : null;
});
</script>

<template>
  <QrScreen :title="t('person.title')" @back="emit('back')">
    <div class="flex flex-col items-center gap-1 pb-6 pt-4 text-center low:pb-2 low:pt-0">
      <UserAvatar :address="address" size="xl" aria-hidden="true" />
      <h2 v-if="alias || ownName" dir="auto" class="max-w-full break-words pt-3 text-xl font-semibold text-text-color">
        {{ alias || ownName }}
      </h2>
      <div v-else-if="account === 'loading'" class="mt-4 h-6 w-36 animate-pulse rounded bg-neutral-grad-0" />
      <p v-if="alias && ownName && alias !== ownName" dir="auto" class="max-w-full break-words text-sm text-text-on-main-bg-color">
        {{ ownName }}
      </p>
      <p class="break-all pt-1 font-mono text-xs leading-relaxed text-text-on-main-bg-color [text-wrap:balance]">{{ address }}</p>
    </div>

    <p role="status" class="text-center text-sm leading-relaxed text-text-color">{{ note ? t(note) : "" }}</p>

    <template #footer>
      <Button v-if="state.isBlocked" size="lg" :disabled="state.isUnblocking" @click="unblock">
        {{ t("chatInfo.unblockUser") }}
      </Button>
      <Button v-else size="lg" :disabled="isNobody || state.isAsked" :aria-busy="state.isAsked" @click="ask">
        {{ t(state.isAsked ? "person.opening" : "person.message") }}
      </Button>
    </template>
  </QrScreen>
</template>
