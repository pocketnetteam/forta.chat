import { loadScreen } from "./ui/load-screen";

export { useQrConnectStore } from "./model/qr-connect-store";
export { default as QrCodeButton } from "./ui/QrCodeButton.vue";

/** Shows whatever is open in the store. */
export const QrConnectHost = loadScreen(() => import("./ui/QrConnectHost.vue"));
