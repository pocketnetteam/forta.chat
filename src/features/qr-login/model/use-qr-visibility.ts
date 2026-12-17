import { onMounted, onScopeDispose } from "vue";
import { App } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { isNative } from "@/shared/lib/platform";

/** Native appStateChange also covers WebViews that do not report visibility reliably. */
export function useQrVisibility(onHide: () => void): void {
  let isDisposed = false;
  let appListener: PluginListenerHandle | undefined;
  const handleVisibility = (): void => { if (document.hidden) onHide(); };
  onMounted(() => {
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", onHide);
    if (isNative) {
      void App.addListener("appStateChange", ({ isActive }) => {
        if (!isActive) onHide();
      }).then((listener) => {
        if (isDisposed) void listener.remove();
        else appListener = listener;
      }).catch(() => { /* document visibility remains available */ });
    }
  });
  onScopeDispose(() => {
    isDisposed = true;
    document.removeEventListener("visibilitychange", handleVisibility);
    window.removeEventListener("pagehide", onHide);
    void appListener?.remove();
  });
}
