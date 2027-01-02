<script setup lang="ts">
/**
 * Settings → PIN lock. Under the separate PIN this page is about "the PIN" and
 * shows neither that there is another one nor what only the other one can do.
 */
import { useAuthStore } from "@/entities/auth";
import { useUserStore } from "@/entities/user/model";
import {
  AUTO_LOCK_MINUTES,
  LOCKED_NOTIFICATIONS,
  readLockSettings,
  writeLockSettings,
  type LockSettings,
} from "@/shared/lib/app-lock/lock-settings";
import { isNative, isWeb } from "@/shared/lib/platform";
import { useToast } from "@/shared/lib/use-toast";
import { currentVault, isVaultOn, vaultRevision } from "@/shared/lib/vault";
import { isCryptoAvailable } from "@/shared/lib/vault/crypto";
import { RadioList } from "@/shared/ui/radio-list";
import { SettingsSection } from "@/shared/ui/settings-section";
import { lockNow, tellPlatform } from "../model/app-lock";
import type { PinTask } from "../model/use-pin-task";
import PinDialog from "./PinDialog.vue";

const { t } = useI18n();
const { toast } = useToast();
const authStore = useAuthStore();
const userStore = useUserStore();

/** What this page needs of the vault: the vault itself stays the same object and would not renew the page. */
const pins = computed(() => {
  void vaultRevision.value;
  const vault = isVaultOn() ? currentVault() : null;
  if (!vault) return null;
  const isMain = vault.scope === "main";
  return {
    isMain,
    hasSeparate: isMain && vault.hasSeparatePin,
    separateAddress: isMain ? vault.accounts().find((account) => account.separate)?.address : undefined,
    hasHardwareKey: vault.deviceKey !== "",
  };
});
/** Only the PIN protects a copy of the data, no hardware. */
const weakness = computed(() => {
  if (!isNative) return t("pin.protectsWeb");
  return pins.value && !pins.value.hasHardwareKey ? t("pin.protectsPhone") : "";
});
const isMain = computed(() => !!pins.value?.isMain);
const settings = ref(readLockSettings());
const task = ref<PinTask | null>(null);

function save(change: Partial<LockSettings>): void {
  settings.value = writeLockSettings(change);
  void tellPlatform();
}

const autoLockOptions = computed(() => AUTO_LOCK_MINUTES.map((value) => ({ value, label: t(`pin.autoLock${value}`) })));
const NOTIFICATION_TEXT = {
  hidden: "pin.notificationsHidden",
  none: "pin.notificationsNone",
  full: "pin.notificationsFull",
} as const;
const notificationOptions = computed(() =>
  LOCKED_NOTIFICATIONS.map((value) => ({ value, label: t(NOTIFICATION_TEXT[value]) })));

/** Why there can be no PIN right now. */
const obstacle = computed(() => {
  if (!isCryptoAvailable()) return t("pin.unavailable");
  return authStore.registrationPending ? t("pin.registering") : "";
});

/** What the separate PIN opens, for the main PIN to see. */
const separate = computed(() => {
  if (!pins.value?.hasSeparate) return null;
  const address = pins.value.separateAddress;
  return { name: address ? userStore.getUser(address)?.name || address : null };
});
const hasSeveralAccounts = computed(() => authStore.sessions.length > 1);

const MAIN_BUTTON = "min-h-tap w-full rounded-xl bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color transition-opacity hover:opacity-90";
const ROW = "min-h-tap w-full rounded-xl border border-neutral-grad-0 px-4 py-2.5 text-left text-sm font-medium transition-colors hover:bg-neutral-grad-0";

const DONE_TEXT = {
  set: "pin.doneSet",
  change: "pin.doneChanged",
  off: "pin.doneOff",
  account: "pin.doneAccount",
  "account-off": "pin.doneAccountOff",
} as const;
function onDone(): void {
  if (!task.value) return;
  toast(t(DONE_TEXT[task.value]), "success");
  task.value = null;
  settings.value = readLockSettings();
}
</script>

<template>
  <div class="mx-auto max-w-2xl space-y-8 p-6" data-testid="pin-settings">
    <div v-if="!pins" class="space-y-4">
      <p class="text-sm leading-relaxed text-text-color">{{ t("pin.about") }}</p>
      <p class="rounded-xl border border-color-star-yellow/40 bg-color-star-yellow/5 p-4 text-sm leading-relaxed text-text-color">
        {{ t("pin.aboutForgot") }}
      </p>
      <p v-if="obstacle" class="text-sm text-text-on-main-bg-color" data-testid="pin-obstacle">{{ obstacle }}</p>
      <button v-else type="button" :class="MAIN_BUTTON" data-testid="pin-set" @click="task = 'set'">
        {{ t("pin.set") }}
      </button>
    </div>

    <template v-else>
      <div>
        <button type="button" :class="MAIN_BUTTON" data-testid="pin-lock-now" @click="lockNow()">
          {{ t("pin.lockNow") }}
        </button>
        <button type="button" class="mt-2 text-text-color" :class="ROW" data-testid="pin-change" @click="task = 'change'">
          {{ t("pin.change") }}
        </button>
      </div>

      <SettingsSection
        :title="t('pin.autoLock')"
        :description="t(isNative ? 'pin.autoLockDesc' : 'pin.autoLockDescDesktop')"
      >
        <RadioList
          name="pin-auto-lock"
          :label="t('pin.autoLock')"
          :options="autoLockOptions"
          :model-value="settings.autoLockMinutes"
          @update:model-value="save({ autoLockMinutes: $event })"
        />
      </SettingsSection>

      <SettingsSection :title="t('pin.notifications')" :description="t('pin.notificationsCalls')">
        <RadioList
          name="pin-notifications"
          :label="t('pin.notifications')"
          :options="notificationOptions"
          :model-value="settings.lockedNotifications"
          @update:model-value="save({ lockedNotifications: $event })"
        />
      </SettingsSection>

      <SettingsSection v-if="isMain" :title="t('pin.account')" :description="t('pin.accountDesc')" data-testid="pin-separate">
        <template v-if="separate">
          <p class="rounded-xl bg-background-secondary-theme px-4 py-3 text-sm text-text-color">
            {{ separate.name ? t("pin.accountOpens", { name: separate.name }) : t("pin.accountGone") }}
          </p>
          <button
            v-if="hasSeveralAccounts"
            type="button"
            class="text-text-color" :class="ROW"
            data-testid="pin-account-change"
            @click="task = 'account'"
          >
            {{ t("pin.accountChange") }}
          </button>
          <button type="button" class="text-color-bad" :class="ROW" data-testid="pin-account-off" @click="task = 'account-off'">
            {{ t("pin.accountRemove") }}
          </button>
        </template>
        <button
          v-else-if="hasSeveralAccounts"
          type="button"
          class="text-text-color" :class="ROW"
          data-testid="pin-account-set"
          @click="task = 'account'"
        >
          {{ t("pin.accountSet") }}
        </button>
        <p v-else class="text-sm text-text-on-main-bg-color">{{ t("pin.accountNeedsTwo") }}</p>
      </SettingsSection>
    </template>

    <!-- What else belongs on this page, whether or not there is a PIN. -->
    <slot />

    <SettingsSection :title="t('pin.protects')">
      <ul class="space-y-2 text-sm leading-relaxed text-text-on-main-bg-color">
        <li>{{ t("pin.protectsYes") }}</li>
        <li>{{ t("pin.protectsNo") }}</li>
        <li v-if="weakness">{{ weakness }}</li>
        <li v-if="isWeb">{{ t("pin.oldCopies") }}</li>
      </ul>
    </SettingsSection>

    <button v-if="isMain" type="button" class="text-color-bad" :class="ROW" data-testid="pin-off" @click="task = 'off'">
      {{ t("pin.turnOff") }}
    </button>

    <PinDialog v-if="task" :key="task" :task="task" @close="task = null" @done="onDone" />
  </div>
</template>
