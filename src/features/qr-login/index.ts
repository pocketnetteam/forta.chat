import { defineAsyncComponent } from "vue";

export const AccountLoginQrModal = defineAsyncComponent(() => import("./ui/AccountLoginQrModal.vue"));
export const ScanLoginQrModal = defineAsyncComponent(() => import("./ui/ScanLoginQrModal.vue"));
