// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia, type Pinia } from "pinia";
import { nextTick, reactive } from "vue";
import type { TestPlatform } from "@/test-utils/locked-app";

const h = vi.hoisted(() => ({
  platform: null as unknown as TestPlatform,
  auth: null as unknown as { address: string | null; isAuthenticated: boolean },
  toast: vi.fn(),
}));
vi.mock("@/shared/lib/app-lock/lock-platform", async () => {
  const { TestPlatform } = await import("@/test-utils/locked-app");
  return { lockPlatform: (h.platform = new TestPlatform()) };
});
vi.mock("@/entities/auth", () => ({ useAuthStore: () => h.auth }));
vi.mock("@/entities/call", () => ({ useCallStore: () => ({ hasLiveCall: false }) }));
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/features/qr-connect/lib/pairing-chat", () => ({}));

import { enterPin, lockNow, setRunning, startLocked } from "@/features/app-lock/model/app-lock";
import { useQrConnectStore } from "@/features/qr-connect";
import { appLocked } from "@/shared/lib/app-lock";
import { buildInviteUrl } from "@/shared/lib/invite-link";
import { currentVault } from "@/shared/lib/vault";
import { ANNA, MAIN_PIN, SEPARATE_PIN, WORK, closePage, seedWithPin, stubReload } from "@/test-utils/locked-app";

const PERSON = "PFriend123456789012345678901234567";
const COMPUTER = "PComputer1234567890123456789012345";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const PAIRING = `https://forta.chat/invite?ref=${COMPUTER}&bw=1&pair=${CODE}`;

let pinia: Pinia | undefined;
let qr: ReturnType<typeof useQrConnectStore>;

/** The page starts and is opened with this PIN, or with what the last one has handed over. */
async function start(pin: string): Promise<void> {
  if (pinia) disposePinia(pinia);
  closePage();
  await startLocked(async () => { await enterPin(pin); });
  h.auth = reactive({
    address: currentVault()!.active(), activeAddress: currentVault()!.active(), isAuthenticated: true, registrationPending: false, matrixReady: true,
    forgetKeysWhileLocked: () => currentVault()!.veil(),
    resumeAfterUnlock: () => undefined,
  });
  setActivePinia((pinia = createPinia()));
  qr = useQrConnectStore();
  qr.waitWhile(() => appLocked.value); // as App.vue does
  setRunning(true);
}
const unlock = async (pin: string) => {
  const result = await enterPin(pin);
  await nextTick();
  return result.kind;
};
const everythingStored = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, h.platform.ticket]);

beforeEach(async () => {
  await seedWithPin({ separate: true });
  h.platform.reset();
  vi.clearAllMocks();
  stubReload();
  await start(MAIN_PIN);
});
afterEach(() => {
  setRunning(false);
  vi.restoreAllMocks();
});

describe("a code or a link that comes while the app is locked", () => {
  it.each([
    ["a person", buildInviteUrl(PERSON), "person"],
    ["a computer", PAIRING, "pairing"],
    ["a text", "hello", "note"],
  ])("opens nothing before the PIN, and %s after it", async (_what, text, name) => {
    lockNow();
    qr.openText(text);
    expect([qr.isReady, qr.isOpen]).toEqual([false, false]);
    expect(everythingStored()).not.toContain(CODE);
    expect(await unlock(MAIN_PIN)).toBe("opened");
    expect(qr.view?.name).toBe(name);
    expect(h.toast).not.toHaveBeenCalled(); // nobody is asked to sign in
  });

  it("opens for the account of a separate PIN, which knows no other one", async () => {
    qr.openPerson(PERSON); // seen under the main PIN: must not come back
    lockNow();
    qr.openText(buildInviteUrl(ANNA.address));
    expect(await unlock(SEPARATE_PIN)).toBe("restarting");
    await start(SEPARATE_PIN);
    expect(h.auth.address).toBe(WORK.address);
    expect(qr.view).toEqual({ name: "person", address: ANNA.address }); // like a stranger
    qr.back();
    expect(qr.isOpen).toBe(false);
    qr.openText(buildInviteUrl(WORK.address));
    expect(qr.view).toEqual({ name: "note", note: { kind: "self" } });
  });

  it("is forgotten when another PIN starts the page anew and it holds a secret", async () => {
    lockNow();
    qr.openText(PAIRING);
    await unlock(SEPARATE_PIN);
    expect(everythingStored()).not.toContain(CODE);
    await start(SEPARATE_PIN);
    expect(qr.isOpen).toBe(false);
  });
});
