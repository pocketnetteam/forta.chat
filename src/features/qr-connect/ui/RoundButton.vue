<script setup lang="ts">
/** A button over the camera's picture: an icon (SVG content in the slot) and its name.
 *  With `isPressed` it is a switch. */
withDefaults(defineProps<{ label: string; isPressed?: boolean; disabled?: boolean }>(), { isPressed: undefined });
const emit = defineEmits<{ click: [] }>();
</script>

<template>
  <button
    type="button"
    class="btn-press flex w-24 flex-col items-center gap-1.5 text-xs font-medium text-white disabled:opacity-50"
    :disabled="disabled"
    :aria-pressed="isPressed"
    @click="emit('click')"
  >
    <span class="flex h-14 w-14 items-center justify-center rounded-full" :class="isPressed ? 'bg-color-bg-ac text-white' : 'bg-white text-black'">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><slot /></svg>
    </span>
    {{ label }}
  </button>
</template>
