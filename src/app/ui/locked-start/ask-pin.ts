import { createPinia, disposePinia } from "pinia";
import { createApp } from "vue";
import { followThemeInStatusBar } from "@/app/providers/status-bar";
import { setupInitialTheme } from "@/app/providers/theme";
import { useLocaleStore } from "@/entities/locale";
import { isAndroid, isNative } from "@/shared/lib/platform";
import LockedStart from "./LockedStart.vue";

/** Without a listener Back would walk through the history of the page. */
async function leaveOnBack(): Promise<() => void> {
  const { App } = await import("@capacitor/app");
  const listener = await App.addListener("backButton", () => void App.minimizeApp());
  return () => void listener.remove();
}

/**
 * Show the lock screen as an app of its own, with its own stores, and resolve
 * once a PIN has opened the vault. The stores of the real app are made after
 * that: what they read at the start is there only then.
 */
export async function askPinAtStart(): Promise<void> {
  const host = document.createElement("div");
  host.setAttribute("data-lock-layer", "");
  document.body.appendChild(host);

  const pinia = createPinia();
  const back = isAndroid ? leaveOnBack().catch(() => undefined) : undefined;
  await new Promise<void>((opened) => {
    const app = createApp(LockedStart, {
      onOpened: () => {
        app.unmount();
        opened();
      },
    });
    app.use(pinia);
    setupInitialTheme();
    useLocaleStore(); // the language of the page
    if (isNative) void followThemeInStatusBar().catch(() => undefined);
    app.mount(host);
  });
  host.remove();
  disposePinia(pinia);
  (await back)?.();
}
