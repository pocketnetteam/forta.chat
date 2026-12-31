import { defineAsyncComponent } from "vue";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import { useQrConnectStore } from "./model/qr-connect-store";

export { OPEN_LINK_EVENT, useQrConnectStore } from "./model/qr-connect-store";

/** The screens, loaded when the first one opens. */
export const QrConnectHost = defineAsyncComponent({
  loader: () => import("./ui/QrConnectHost.vue"),
  onError: (error, _retry, fail) => {
    console.warn("[qr-connect] screens not loaded:", error);
    useToast().toast(tRaw("qrConnect.notLoaded"), "error");
    useQrConnectStore().closePairing();
    fail();
  },
});
