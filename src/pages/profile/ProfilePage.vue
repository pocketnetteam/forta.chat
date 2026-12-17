<script setup lang="ts">
import MainLayout from "@/widgets/layouts/MainLayout.vue";
import { ShareProfileQrButton, UserProfileInfo } from "@/features/user-profile";
import { useAndroidBackHandler } from "@/shared/lib/composables/use-android-back-handler";

const router = useRouter();

useAndroidBackHandler("profile-page", 50, () => {
  router.push({ name: "ChatPage" });
  return true;
});

const goToEdit = () => {
  router.push({ name: "ProfileEditPage" });
};
</script>

<template>
  <MainLayout>
    <div class="mx-auto max-w-2xl px-4 py-6 md:px-6">
      <ShareProfileQrButton />
      <UserProfileInfo />
      <div class="mt-6">
        <Button variant="outline" @click="goToEdit">Edit Profile</Button>
      </div>
    </div>
  </MainLayout>
</template>
