import { defineAsyncComponent, type Component } from "vue";
import { tRaw } from "@/shared/lib/i18n";
import { useToast } from "@/shared/lib/use-toast";
import { useQrConnectStore } from "../model/qr-connect-store";

/** A screen that is loaded when it is opened, so that nothing of it is there at the
 *  start of the app. Says so when that fails, instead of showing nothing. */
export function loadScreen<T extends Component>(loader: () => Promise<{ default: T }>) {
  return defineAsyncComponent<T>({
    loader,
    onError: (error, _retry, fail) => {
      console.warn("[qr-connect] screen not loaded:", error);
      useToast().toast(tRaw("qrConnect.notLoaded"), "error");
      useQrConnectStore().close();
      fail();
    },
  });
}
