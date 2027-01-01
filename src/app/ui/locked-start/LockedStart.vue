<script setup lang="ts">
/** The lock screen at the start: there is no app behind it yet. */
import { LockScreen } from "@/features/app-lock";
import { useKeyboardInsets } from "@/shared/lib/keyboard";
import { isElectron } from "@/shared/lib/platform";
import LockedTitleBar from "@/widgets/title-bar/LockedTitleBar.vue";

const emit = defineEmits<{ opened: [] }>();

useKeyboardInsets();
</script>

<template>
  <LockScreen class="fixed inset-0 z-[45]" @opened="emit('opened')">
    <template #top>
      <LockedTitleBar v-if="isElectron" />
    </template>
  </LockScreen>
</template>
