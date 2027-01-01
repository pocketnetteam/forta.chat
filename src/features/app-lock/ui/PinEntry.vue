<script setup lang="ts">
import { hapticImpact } from "@/shared/lib/haptics";
import { PIN_DIGITS, PIN_MAX_LENGTH } from "@/shared/lib/vault/pin-policy";
import type { PinInput } from "@/shared/lib/vault/vault-format";
import Spinner from "@/shared/ui/spinner/Spinner.vue";

interface Props {
  title: string;
  /** Under the title: what this PIN is for. Gives way to `error`. */
  hint?: string;
  error?: string;
  input: PinInput;
  /** The PIN is being checked. */
  busy?: boolean;
  /** No entry for now (too many wrong ones). */
  disabled?: boolean;
  submitLabel?: string;
}

const props = defineProps<Props>();
const emit = defineEmits<{ submit: [pin: string] }>();

const { t } = useI18n();
const titleId = useId();

const typed = ref("");
const fieldRef = ref<HTMLInputElement>();
const isShaking = ref(false);
const isBlocked = computed(() => props.busy || props.disabled);

function submit(): void {
  if (isBlocked.value || !typed.value) return;
  emit("submit", typed.value);
}

function addDigit(digit: string): void {
  if (isBlocked.value || typed.value.length >= PIN_DIGITS) return;
  typed.value += digit;
  void hapticImpact("LIGHT").catch(() => undefined);
  if (typed.value.length === PIN_DIGITS) submit();
}

function deleteDigit(): void {
  if (!isBlocked.value) typed.value = typed.value.slice(0, -1);
}

/** A real keyboard works on the pad as well; the field takes care of itself. */
function onKeydown(event: KeyboardEvent): void {
  if (props.input !== "digits6" || event.ctrlKey || event.metaKey || event.altKey) return;
  if (/^[0-9]$/.test(event.key)) addDigit(event.key);
  else if (event.key === "Backspace") deleteDigit();
  else return;
  event.preventDefault();
}
onMounted(() => window.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  typed.value = "";
});

const focusField = (): void => void nextTick(() => fieldRef.value?.focus());
watch(() => props.input, (input) => {
  typed.value = "";
  if (input === "any") focusField();
}, { immediate: true });

/** Empty the entry; `wrong`: show that it was not accepted. */
function reset({ wrong = false } = {}): void {
  typed.value = "";
  if (props.input === "any") focusField();
  if (!wrong) return;
  isShaking.value = true;
  void hapticImpact("HEAVY").catch(() => undefined);
}
defineExpose({ reset });

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
</script>

<template>
  <div class="pin-entry" role="group" :aria-labelledby="titleId">
    <div class="pin-head flex flex-col items-center text-center">
      <h2 :id="titleId" class="text-lg font-semibold text-text-color">{{ title }}</h2>
      <p
        class="mt-1 min-h-[2.5rem] max-w-xs text-sm"
        :class="error ? 'text-color-bad' : 'text-text-on-main-bg-color'"
        :role="error ? 'alert' : undefined"
        data-testid="pin-message"
      >
        {{ error || hint }}
      </p>

      <div
        v-if="input === 'digits6'"
        class="pin-dots mt-2 flex h-6 items-center justify-center"
        :class="{ 'pin-shake': isShaking }"
        @animationend="isShaking = false"
      >
        <Spinner v-if="busy" size="sm" />
        <template v-else>
          <span
            v-for="n in PIN_DIGITS"
            :key="n"
            aria-hidden="true"
            class="h-3 w-3 rounded-full border-2 transition-colors"
            :class="n <= typed.length ? 'border-color-bg-ac bg-color-bg-ac' : 'border-neutral-grad-3'"
          />
        </template>
        <span class="sr-only" role="status">
          {{ busy ? t("pin.checking") : t("pin.entered", { n: typed.length, total: PIN_DIGITS }) }}
        </span>
      </div>
    </div>

    <div v-if="input === 'digits6'" class="pin-pad mt-5" role="group" :aria-label="t('pin.pad')">
      <button
        v-for="key in KEYS"
        :key="key"
        type="button"
        class="pin-key bg-neutral-grad-0 text-text-color active:bg-neutral-grad-1"
        :disabled="isBlocked"
        :data-testid="`pin-key-${key}`"
        @click="addDigit(key)"
      >
        {{ key }}
      </button>
      <slot name="corner"><span /></slot>
      <button
        type="button"
        class="pin-key bg-neutral-grad-0 text-text-color active:bg-neutral-grad-1"
        :disabled="isBlocked"
        data-testid="pin-key-0"
        @click="addDigit('0')"
      >
        0
      </button>
      <button
        type="button"
        class="pin-key text-text-color active:bg-neutral-grad-0"
        :disabled="isBlocked || !typed"
        :aria-label="t('pin.delete')"
        data-testid="pin-delete"
        @click="deleteDigit"
      >
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z" />
          <path d="m18 9-6 6M12 9l6 6" />
        </svg>
      </button>
    </div>

    <form v-else class="mt-4 flex w-full max-w-xs flex-col gap-3 justify-self-center" @submit.prevent="submit">
      <input
        ref="fieldRef"
        v-model="typed"
        type="password"
        name="forta-lock"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        :aria-label="t('pin.field')"
        :maxlength="PIN_MAX_LENGTH"
        :disabled="isBlocked"
        class="h-12 w-full rounded-xl border border-neutral-grad-1 bg-background-secondary-theme px-4 text-center text-lg text-text-color outline-none focus:border-color-bg-ac disabled:opacity-60"
        :class="{ 'pin-shake': isShaking }"
        data-testid="pin-field"
        @animationend="isShaking = false"
      />
      <button
        type="submit"
        :disabled="isBlocked || !typed"
        class="flex min-h-tap items-center justify-center rounded-xl bg-color-bg-ac px-4 py-2.5 text-sm font-medium text-text-on-bg-ac-color transition-opacity disabled:opacity-50"
        data-testid="pin-submit"
      >
        <Spinner v-if="busy" size="sm" />
        <span v-else>{{ submitLabel ?? t("pin.next") }}</span>
      </button>
    </form>

    <div v-if="$slots.footer" class="pin-foot mt-4 flex justify-center">
      <slot name="footer" />
    </div>
  </div>
</template>

<style scoped>
.pin-entry {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: center;
  width: 100%;
}
.pin-dots {
  gap: 1rem;
}
.pin-pad {
  --key: 4.25rem;
  --gap: 1.5rem;
  display: grid;
  grid-template-columns: repeat(3, var(--key));
  gap: 0.875rem var(--gap);
}
.pin-key {
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--key);
  height: var(--key);
  border-radius: 9999px;
  font-size: 1.625rem;
  line-height: 1;
  transition: background-color 0.1s;
  touch-action: manipulation;
  user-select: none;
}
.pin-key:disabled {
  opacity: 0.45;
}
/* Large text on a narrow screen: the pad stays inside it. */
@supports (width: min(1px, 1px)) {
  .pin-pad {
    --key: min(4.25rem, 21vw);
    --gap: min(1.5rem, 6vw);
  }
  .pin-dots {
    gap: min(1rem, 4vw);
  }
}
@media (max-height: 680px) {
  .pin-pad {
    --key: 3.5rem;
    row-gap: 0.625rem;
  }
  @supports (width: min(1px, 1px)) {
    .pin-pad { --key: min(3.5rem, 21vw); }
  }
}
/* A phone on its side: the pad goes next to the text. */
@media (max-height: 460px) and (min-width: 520px) {
  .pin-entry {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 2rem;
  }
  .pin-pad {
    --key: 3rem;
    --gap: 1.25rem;
    grid-row: 1 / span 2;
    grid-column: 2;
    row-gap: 0.5rem;
    margin-top: 0;
  }
}
.pin-shake {
  animation: pin-shake 0.36s ease-in-out;
}
@keyframes pin-shake {
  20%, 60% { transform: translateX(-8px); }
  40%, 80% { transform: translateX(8px); }
}
@media (prefers-reduced-motion: reduce) {
  .pin-shake { animation-duration: 0.01s; }
}
</style>
