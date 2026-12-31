// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick, reactive, ref } from "vue";
import type { PairingProgress } from "../lib/pairing-chat";

const ME = "PMyAddress123456789012345678901234";
const COMPUTER = "PComputer1234567890123456789012345";
const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const OTHER_CODE = "Zz3_-fGh1jKlMnOpQrStUw";
const link = (code = CODE, address = COMPUTER) => `https://forta.chat/invite?ref=${address}&bw=1&pair=${code}`;

const auth = reactive({ address: ME as string | null, isAuthenticated: true, registrationPending: false, matrixReady: true });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));

let progress: PairingProgress;
const chat = vi.hoisted(() => ({
  openPairingChat: vi.fn(async (_: string) => "!pair:test"),
  whereIsComputer: vi.fn(() => "here"),
  askComputer: vi.fn(async (roomId: string, computer: string, _code: string) => ({ roomId, computer, clientId: "c1", knownAnswers: new Set() })),
  readPairingProgress: vi.fn(),
  takeBackRequest: vi.fn(async () => true),
  repeatRequest: vi.fn(),
  removeIfUnused: vi.fn(async () => "kept"),
  removeUnusedPairingChats: vi.fn(async () => undefined),
}));
vi.mock("../lib/pairing-chat", () => chat);

import { useQrConnectStore } from "./qr-connect-store";

let qr: ReturnType<typeof useQrConnectStore>;
let logged: string[];
const isPairingOpen = () => qr.view?.name === "pairing";
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1_000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  Object.assign(auth, { address: ME, isAuthenticated: true, registrationPending: false });
  progress = { request: "sent", waitsForKeys: false, answer: null, computer: "here" };
  chat.readPairingProgress.mockImplementation(async () => progress);
  logged = [];
  for (const level of ["error", "warn", "info", "log"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(" ")); });
  }
  setActivePinia(createPinia());
  qr = useQrConnectStore();
});
afterEach(() => {
  // Whatever happened: the code is in no log, storage, toast or state.
  const seen = [logged, toast.mock.calls, { ...localStorage }, { ...sessionStorage }, qr.$state].map((x) => JSON.stringify(x)).join();
  expect(seen).not.toContain(CODE);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a pairing code", () => {
  it("opens the question from a scanned text and from an app link alike, and does nothing else", async () => {
    qr.openText(link());
    expect(isPairingOpen()).toBe(true);
    expect(qr.session?.view).toMatchObject({ phase: "confirm", computer: COMPUTER });
    await seconds(60);
    expect(chat.openPairingChat).not.toHaveBeenCalled();

    qr.close();
    qr.openPairing({ address: COMPUTER, code: CODE });
    expect(isPairingOpen()).toBe(true);
    expect(qr.session?.view.phase).toBe("confirm");
  });

  it("comes back to the same attempt when it is opened again", async () => {
    qr.openText(link());
    void qr.session!.confirm();
    await seconds(1);
    qr.back();
    expect(qr.isOpen).toBe(false);
    const session = qr.session;
    qr.openText(link());
    expect(qr.session).toBe(session);
    expect(qr.session?.view.phase).toBe("waiting");
    expect(chat.askComputer).toHaveBeenCalledTimes(1);
  });

  it("does not go on without the person: whoever leaves the question has not agreed", async () => {
    qr.openText(link());
    qr.back();
    await seconds(60);
    expect(chat.openPairingChat).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("takes the place of an older one", async () => {
    qr.openText(link(OTHER_CODE));
    void qr.session!.confirm();
    await seconds(1);
    const old = qr.session!;
    qr.openText(link());
    expect(qr.session).not.toBe(old);
    expect(qr.session?.view.phase).toBe("confirm");
    chat.readPairingProgress.mockClear();
    await seconds(5);
    expect(chat.readPairingProgress).not.toHaveBeenCalled(); // nobody follows the old one
  });

  it("says so when Bastywin uses the person's own account", () => {
    qr.openText(link(CODE, ME));
    expect(qr.session?.view).toMatchObject({ phase: "failed", failure: "ownAccount" });
  });

  it("tells whoever closed the screen how it ended", async () => {
    qr.openText(link());
    void qr.session!.confirm();
    await seconds(1);
    qr.back();
    progress = { ...progress, answer: { answer: "ok", sentence: "" } };
    await seconds(1);
    expect(toast).toHaveBeenCalledWith("system.bastywinConnected", "success", expect.any(Number));
  });

  it("names the reason of a refusal there, and says nothing while the screen shows it", async () => {
    qr.openText(link());
    void qr.session!.confirm();
    await seconds(1);
    progress = { ...progress, answer: { answer: "refused", sentence: "" } };
    await seconds(1);
    expect(toast).not.toHaveBeenCalled();

    qr.openText(link());
    progress = { ...progress, answer: null };
    void qr.session!.confirm();
    await seconds(1);
    qr.back();
    progress = { ...progress, answer: { answer: "refused", sentence: "" } };
    await seconds(1);
    expect(toast).toHaveBeenCalledWith("system.bastywinRefused", "error", expect.any(Number));
  });
});

describe("a pairing code that comes too early", () => {
  it("waits in memory until somebody is signed in", async () => {
    Object.assign(auth, { address: null, isAuthenticated: false });
    qr.openPairing({ address: COMPUTER, code: CODE });
    expect(isPairingOpen()).toBe(false);
    expect(toast).toHaveBeenCalledWith("qrConnect.signInFirst", "info", expect.any(Number));
    await seconds(120);
    Object.assign(auth, { address: ME, isAuthenticated: true });
    await nextTick();
    expect(isPairingOpen()).toBe(true);
    expect(qr.session?.view.phase).toBe("confirm");
  });

  it("does not get younger by waiting", async () => {
    auth.registrationPending = true;
    qr.openPairing({ address: COMPUTER, code: CODE });
    await seconds(301);
    auth.registrationPending = false;
    await nextTick();
    expect(qr.session?.view).toMatchObject({ phase: "failed", failure: "late" });
  });

  it("waits behind the PIN lock without a word, and only the newest one opens", async () => {
    const isLocked = ref(true);
    qr.waitWhile(() => isLocked.value);
    qr.openPairing({ address: COMPUTER, code: OTHER_CODE });
    qr.openPairing({ address: COMPUTER, code: CODE });
    await seconds(1);
    expect(qr.isReady).toBe(false);
    expect(isPairingOpen()).toBe(false);
    expect(toast).not.toHaveBeenCalled();
    isLocked.value = false;
    await nextTick();
    expect(isPairingOpen()).toBe(true);
    expect(qr.session?.isFor({ address: COMPUTER, code: CODE })).toBe(true);
  });
});

describe("another account", () => {
  it("ends the attempt and closes the screen", async () => {
    qr.openText(link());
    void qr.session!.confirm();
    await seconds(1);
    auth.address = "POther567890123456789012345678901";
    expect(isPairingOpen()).toBe(false);
    expect(qr.session).toBeNull();
    chat.readPairingProgress.mockClear();
    await seconds(5);
    expect(chat.readPairingProgress).not.toHaveBeenCalled();
  });

  it("does not get a code that was waiting for the last one", async () => {
    auth.registrationPending = true;
    qr.openPairing({ address: COMPUTER, code: CODE });
    auth.address = null;
    Object.assign(auth, { address: "POther567890123456789012345678901", registrationPending: false });
    await nextTick();
    expect(isPairingOpen()).toBe(false);
  });
});
