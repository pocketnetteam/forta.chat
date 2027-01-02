import { watch } from "vue";
import { useThemeStore } from "@/entities/theme";
import { pageColor } from "@/shared/lib/page-color";

/**
 * Draw under the status bar and keep its icons readable on the app's theme.
 *
 * Capacitor's Style semantics are platform-consistent:
 *   Style.Dark  → light text/icons (use on dark backgrounds)
 *   Style.Light → dark text/icons  (use on light backgrounds)
 *
 * Every call is wrapped on its own, so that one failure does not break the
 * theme switch. Native only.
 */
export async function followThemeInStatusBar(): Promise<void> {
  const { StatusBar, Style } = await import("@capacitor/status-bar");
  try {
    await StatusBar.setOverlaysWebView({ overlay: true });
  } catch (e) {
    console.warn("[StatusBar] setOverlaysWebView failed:", e);
  }

  const themeStore = useThemeStore();
  const syncStatusBar = async () => {
    try {
      await StatusBar.setStyle({ style: themeStore.isDarkMode ? Style.Dark : Style.Light });
    } catch (e) {
      console.warn("[StatusBar] setStyle failed:", e);
    }
    const color = pageColor();
    if (!color) return;
    try {
      await StatusBar.setBackgroundColor({ color });
    } catch {
      // iOS: not implemented. The status bar is transparent over the WebView,
      // so the CSS background already shows through.
    }
  };
  void syncStatusBar();
  watch(() => themeStore.isDarkMode, syncStatusBar);
}
