<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "@/shared/lib/i18n";
import { copyToClipboard } from "@/shared/lib/share-link";
import Button from "@/shared/ui/button/Button.vue";

/** Says on itself how it went: a toast would be behind these screens. */
const props = defineProps<{ text: string; label: string }>();

const RESULT_MS = 2_500;

const { t } = useI18n();
const result = ref<"copied" | "failed" | null>(null);
const resultText = computed(() =>
  result.value === "copied" ? t("invite.copied") : result.value === "failed" ? t("qrConnect.copyFailed") : "");

let timer: ReturnType<typeof setTimeout> | undefined;
const handleCopy = async () => {
  clearTimeout(timer);
  result.value = await copyToClipboard(props.text).then(() => "copied" as const, () => "failed" as const);
  timer = setTimeout(() => { result.value = null; }, RESULT_MS);
};
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <Button size="lg" variant="secondary" @click="handleCopy">{{ resultText || label }}</Button>
  <span role="status" class="sr-only">{{ resultText }}</span>
</template>
