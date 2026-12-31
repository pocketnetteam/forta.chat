import { onScopeDispose, readonly, ref } from "vue";
import { App } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { isNative } from "@/shared/lib/platform";

/** False while the tab or the app is in the background. The native event as well: not
 *  every WebView reports its visibility. */
export function useIsVisible() {
  const isVisible = ref(!document.hidden);
  let isDisposed = false;
  let appListener: PluginListenerHandle | undefined;

  const handleVisibility = () => { isVisible.value = !document.hidden; };
  document.addEventListener("visibilitychange", handleVisibility);
  if (isNative) {
    App.addListener("appStateChange", ({ isActive }) => { isVisible.value = isActive; })
      .then((listener) => {
        if (isDisposed) void listener.remove();
        else appListener = listener;
      })
      .catch(() => { /* the document still tells */ });
  }
  onScopeDispose(() => {
    isDisposed = true;
    document.removeEventListener("visibilitychange", handleVisibility);
    void appListener?.remove();
  });
  return readonly(isVisible);
}
