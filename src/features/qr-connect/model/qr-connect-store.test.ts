// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia, type Pinia } from "pinia";
import { nextTick, reactive, ref } from "vue";
import { buildInviteUrl } from "@/shared/lib/invite-link";

const ME = "PMyAddress123456789012345678901234";
const OTHER_ME = "POther567890123456789012345678901";
const PERSON = "PFriend123456789012345678901234567";
const COMPUTER = "PComputer1234567890123456789012345";
const KEY = "5J3mBbAH58CpQ3Y5RNJpUKPE62SQ5tfcvU2JpbnkeyhfsYB1Jcn";
const SIGN_IN_CODE = `private:${KEY}`;
const PAIRING = `https://forta.chat/invite?ref=${COMPUTER}&bw=1&pair=Ab3_-fGh1jKlMnOpQrStUw`;

const auth = reactive({ address: ME as string | null, isAuthenticated: true, registrationPending: false, matrixReady: true });
vi.mock("@/entities/auth", () => ({ useAuthStore: () => auth }));
const toast = vi.fn();
vi.mock("@/shared/lib/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
const hapticImpact = vi.fn(async (_: string) => undefined);
vi.mock("@/shared/lib/haptics", () => ({ hapticImpact }));
vi.mock("../lib/pairing-chat", () => ({ removeUnusedPairingChats: async () => undefined, whereIsComputer: () => "away" }));

const { useQrConnectStore } = await import("./qr-connect-store");

let pinia: Pinia;
let qr: ReturnType<typeof useQrConnectStore>;
let logged: string[];
const onJoin = vi.fn();
const signOut = () => { Object.assign(auth, { address: null, isAuthenticated: false }); return nextTick(); };
const signIn = (address = ME) => { Object.assign(auth, { address, isAuthenticated: true }); return nextTick(); };
/** Like a start of the app: nothing of the last one is there but the storage. */
const start = () => {
  if (pinia) disposePinia(pinia);
  pinia = createPinia();
  setActivePinia(pinia);
  return useQrConnectStore();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  Object.assign(auth, { address: ME, isAuthenticated: true, registrationPending: false, matrixReady: true });
  window.addEventListener("forta:join-room", onJoin);
  logged = [];
  for (const level of ["error", "warn", "info", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(" ")); });
  }
  vi.spyOn(Storage.prototype, "setItem"); // also what is removed again
  qr = start();
});
afterEach(() => {
  const stored = vi.mocked(Storage.prototype.setItem).mock.calls;
  expect(JSON.stringify([logged, stored, toast.mock.calls, qr.$state, qr.view])).not.toContain(KEY);
  window.removeEventListener("forta:join-room", onJoin);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the screens", () => {
  it("lead from one's own code to the scanner and back, without a pile of them", () => {
    qr.show({ name: "myCode" });
    qr.show({ name: "scanner" });
    qr.back();
    expect(qr.view).toEqual({ name: "myCode" });
    for (let i = 0; i < 3; i++) {
      qr.show({ name: "scanner" });
      qr.show({ name: "myCode" });
    }
    qr.back();
    expect(qr.isOpen).toBe(false);
  });

  it("do not lead back to the camera from a person, but from a code that opens nothing", () => {
    qr.show({ name: "scanner" });
    qr.look("just a text");
    expect(qr.view?.name).toBe("note");
    qr.back();
    expect(qr.view?.name).toBe("scanner");
    qr.look(buildInviteUrl(PERSON));
    expect(qr.view).toEqual({ name: "person", address: PERSON });
    qr.back();
    expect(qr.isOpen).toBe(false);
  });
});

describe("a text from outside", () => {
  it("opens the card of a person", () => {
    qr.openText(buildInviteUrl(PERSON));
    expect(qr.view).toEqual({ name: "person", address: PERSON });
    expect(localStorage.getItem("bastyon-chat-referral")).toBeNull();
  });

  it("shows the card of the last person only", () => {
    qr.openPerson(PERSON);
    qr.openPerson(COMPUTER);
    expect(qr.view).toEqual({ name: "person", address: COMPUTER });
    qr.back();
    expect(qr.isOpen).toBe(false);
  });

  it("says that it is one's own code, from a scan and from a link", () => {
    qr.openText(buildInviteUrl(ME));
    expect(qr.view).toEqual({ name: "note", note: { kind: "self" } });
    qr.close();
    qr.openPerson(ME);
    expect(qr.view).toEqual({ name: "note", note: { kind: "self" } });
  });

  it("hands a group to its own preview, which asks", () => {
    qr.show({ name: "scanner" });
    qr.look("https://forta.chat/join?room=!abc:matrix.test");
    expect((onJoin.mock.calls[0][0] as CustomEvent).detail).toEqual({ roomId: "!abc:matrix.test" });
    expect(qr.isOpen).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    auth.matrixReady = false; // the preview opens later, so something has to be said now
    qr.openText("https://forta.chat/join?room=!abc:matrix.test");
    expect(toast).toHaveBeenCalledWith("pairing.chatServer", "info", expect.any(Number));
  });

  it("only shows a website, a text and a damaged code", () => {
    qr.openText("https://forta.chat.evil.example/invite?ref=x");
    expect(qr.view).toMatchObject({ name: "note", note: { kind: "link", host: "forta.chat.evil.example" } });
    qr.openText("javascript:alert(1)");
    expect(qr.view).toEqual({ name: "note", note: { kind: "text", text: "javascript:alert(1)" } });
    qr.openText(PAIRING.slice(0, -3));
    expect(qr.view).toEqual({ name: "note", note: { kind: "damaged" } });
    qr.back();
    expect(qr.isOpen).toBe(false);
  });

  it("forgets a sign-in code and signs nobody in", () => {
    const before = { ...auth };
    qr.openText(SIGN_IN_CODE);
    expect(qr.view).toEqual({ name: "note", note: { kind: "secret" } });
    qr.show({ name: "scanner" });
    for (let i = 0; i < 20; i++) qr.look(SIGN_IN_CODE);
    expect(qr.view).toEqual({ name: "note", note: { kind: "secret" } });
    expect({ ...auth }).toEqual(before);
    expect(logged).toEqual([]);
    expect(Storage.prototype.setItem).not.toHaveBeenCalled();
  });
});

describe("the camera's looks", () => {
  /** What the camera sees for a while, five times a second. */
  const see = (text: string | null, ms = 200) => {
    for (let passed = 0; passed < ms; passed += 200) {
      qr.look(text);
      vi.advanceTimersByTime(200);
    }
  };

  it("open one code once, with a short buzz, while it stays in front of the camera", () => {
    qr.show({ name: "scanner" });
    see(null, 1_000);
    see("a text", 1_000);
    expect(qr.view?.name).toBe("note");
    qr.back();
    see("a text", 5_000);
    see(null, 600);
    see("a text", 5_000);
    expect(qr.view?.name).toBe("scanner");
    expect(hapticImpact).toHaveBeenCalledTimes(1);

    see(null, 2_000);
    see("a text");
    expect(qr.view?.name).toBe("note");
    expect(hapticImpact).toHaveBeenCalledTimes(2);
  });

  it("open another code at once, and the same one again in a scanner that was opened anew", () => {
    qr.show({ name: "scanner" });
    see("one");
    qr.back();
    see("two");
    expect(qr.view).toMatchObject({ note: { text: "two" } });
    qr.close();
    qr.show({ name: "scanner" });
    see("two");
    expect(qr.view).toMatchObject({ note: { text: "two" } });
  });

  it("count for nothing when another screen is on top: a look can end late", () => {
    see(buildInviteUrl(PERSON));
    expect(qr.isOpen).toBe(false);
    qr.show({ name: "scanner" });
    qr.show({ name: "myCode" });
    see(buildInviteUrl(PERSON));
    expect(qr.view?.name).toBe("myCode");
    qr.show({ name: "scanner" });
    see("a text");
    see(buildInviteUrl(PERSON));
    expect(qr.view?.name).toBe("note");
  });
});

describe("a person's code that comes too early", () => {
  it("opens after the sign-in, and only once", async () => {
    await signOut();
    qr.openPerson(PERSON);
    expect(qr.isOpen).toBe(false);
    expect(toast).toHaveBeenCalledWith("qrConnect.signInFirst", "info", expect.any(Number));
    expect(localStorage.getItem("bastyon-chat-referral")).toBe(PERSON);

    auth.registrationPending = true;
    await signIn();
    expect(qr.isOpen).toBe(false);
    auth.registrationPending = false;
    await nextTick();
    expect(qr.view).toEqual({ name: "person", address: PERSON });
    expect(localStorage.getItem("bastyon-chat-referral")).toBeNull();

    qr = start();
    expect(qr.isOpen).toBe(false);
  });

  it("is still there after a restart of the app", async () => {
    await signOut();
    qr.openPerson(PERSON);
    toast.mockClear();
    qr = start();
    expect(qr.isOpen).toBe(false);
    expect(toast).toHaveBeenCalledExactlyOnceWith("qrConnect.signInFirst", "info", expect.any(Number));
    qr = start(); // and once more
    await signIn();
    expect(qr.view).toEqual({ name: "person", address: PERSON });
    expect(localStorage.getItem("bastyon-chat-referral")).toBeNull();
  });

  it("opens at the start when somebody is signed in, and nothing else that was stored there", () => {
    localStorage.setItem("bastyon-chat-referral", PERSON);
    expect(start().view).toEqual({ name: "person", address: PERSON });
    for (const stored of ["", "../../evil", "x".repeat(41), "https://evil.example"]) {
      localStorage.setItem("bastyon-chat-referral", stored);
      expect(start().isOpen, stored).toBe(false);
    }
  });

  it("waits behind the PIN lock without a word", async () => {
    const isLocked = ref(true);
    qr.waitWhile(() => isLocked.value);
    await nextTick();
    qr.openText(buildInviteUrl(PERSON));
    expect(qr.isOpen).toBe(false);
    expect(toast).not.toHaveBeenCalled();
    isLocked.value = false;
    await nextTick();
    expect(qr.view).toEqual({ name: "person", address: PERSON });
  });

  it("gives way to a newer one", async () => {
    await signOut();
    qr.openPerson(PERSON);
    qr.openText(PAIRING);
    expect(localStorage.getItem("bastyon-chat-referral")).toBeNull();
    await signIn();
    expect(qr.view).toEqual({ name: "pairing" });
    qr.back();
    expect(qr.isOpen).toBe(false);
  });

  it("can turn out to be one's own", async () => {
    await signOut();
    qr.openPerson(OTHER_ME);
    await signIn(OTHER_ME);
    expect(qr.view).toEqual({ name: "note", note: { kind: "self" } });
  });
});

it("closes everything for another account", () => {
  qr.show({ name: "myCode" });
  qr.show({ name: "scanner" });
  auth.address = OTHER_ME;
  expect(qr.isOpen).toBe(false);
});
