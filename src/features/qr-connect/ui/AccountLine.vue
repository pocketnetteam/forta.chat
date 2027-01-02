<script setup lang="ts">
import { computed } from "vue";
import { UserAvatar, useUserStore } from "@/entities/user";
import Spinner from "@/shared/ui/spinner/Spinner.vue";

/** Whose account it is: the name anybody can choose, and the address nobody can. */
const props = defineProps<{ address: string; isLoading?: boolean }>();

const users = useUserStore();
const name = computed(() => users.getUser(props.address)?.name);
</script>

<template>
  <div class="flex items-center gap-3 rounded-xl bg-neutral-grad-0 px-4 py-3">
    <UserAvatar :address="address" size="md" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <p v-if="name" dir="auto" class="truncate text-base font-medium text-text-color">{{ name }}</p>
      <p class="break-all font-mono text-xs leading-relaxed text-text-color [text-wrap:balance]">{{ address }}</p>
    </div>
    <Spinner v-if="isLoading && !name" size="sm" />
  </div>
</template>
