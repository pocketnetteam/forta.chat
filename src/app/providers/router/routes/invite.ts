import type { RouteRecordRaw } from "vue-router";
import { readPairingParams } from "@/shared/lib/bastywin-pair";
import { tRaw } from "@/shared/lib/i18n";
import { buildInviteUrl } from "@/shared/lib/invite-link";
import { REFERRAL_KEY, requestOpenLink } from "@/shared/lib/open-link-request";
import { BASTYON_ADDRESS_RE } from "@/shared/lib/parse-invite-url";
import { useToast } from "@/shared/lib/use-toast";

export const routeName = "InvitePage";

/** Long enough to be read once the app has started. */
const PAIRING_NOTE_MS = 12_000;

export const route: RouteRecordRaw = {
  path: "/invite",
  name: routeName,
  component: () => import("@/pages/welcome"),
  beforeEnter: (to, _from, next) => {
    const params = new URLSearchParams(to.fullPath.split("?")[1]);
    const address = params.get("ref") ?? "";
    if (readPairingParams(params)) {
      // The code of Bastywin on a computer, opened in a browser: only a scan or an
      // app link counts, and it is no invite. The redirect takes it out of the address.
      useToast().toast(tRaw("pairing.scanInApp"), "info", PAIRING_NOTE_MS);
    } else if (BASTYON_ADDRESS_RE.test(address)) {
      // Before the app is up it finds the address there; one that is running hears of it.
      localStorage.setItem(REFERRAL_KEY, address);
      requestOpenLink(buildInviteUrl(address));
    }
    next({ name: "WelcomePage", replace: true });
  },
};
