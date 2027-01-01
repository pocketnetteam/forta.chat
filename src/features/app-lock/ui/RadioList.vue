<script setup lang="ts" generic="T extends string | number">
interface Props {
  name: string;
  options: readonly { value: T; label: string }[];
  modelValue: T;
  /** Names the group for a screen reader. */
  label: string;
}

defineProps<Props>();
const emit = defineEmits<{ "update:modelValue": [value: T] }>();
</script>

<template>
  <div role="radiogroup" :aria-label="label" class="overflow-hidden rounded-xl bg-background-secondary-theme">
    <label
      v-for="option in options"
      :key="option.value"
      class="flex min-h-tap cursor-pointer items-center gap-3 px-4 py-2.5 transition-colors hover:bg-neutral-grad-0"
    >
      <input
        type="radio"
        :name="name"
        :value="option.value"
        :checked="option.value === modelValue"
        class="h-[18px] w-[18px] shrink-0 cursor-pointer appearance-none rounded-full border-2 border-neutral-grad-3 checked:border-[5px] checked:border-color-bg-ac"
        :data-testid="`${name}-${option.value}`"
        @change="emit('update:modelValue', option.value)"
      />
      <span class="text-sm text-text-color">{{ option.label }}</span>
    </label>
  </div>
</template>
