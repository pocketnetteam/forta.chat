import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PairingChat from "../lib/pairing-chat";
import type { PairingProgress } from "../lib/pairing-chat";
import { createPairingSession, type PairingView } from "./pairing-session";

vi.mock("../lib/pairing-chat", () => ({}));

const CODE = "Ab3_-fGh1jKlMnOpQrStUw";
const COMPUTER = "PComputer1234567890123456789012345";
const ROOM = "!pair:matrix.test";
const MINUTE = 60_000;

const idle: PairingProgress = { request: "waiting", waitsForKeys: false, answer: null, computer: "invited" };
let progress: PairingProgress;
const chat = {
  openPairingChat: vi.fn(async () => ROOM),
  whereIsComputer: vi.fn<() => PairingProgress["computer"] | null>(() => "invited"),
  askComputer: vi.fn(async (roomId: string, computer: string) => ({ roomId, computer, clientId: "c1", knownAnswers: new Set<string>() })),
  readPairingProgress: vi.fn(async () => progress),
  takeBackRequest: vi.fn(async () => { progress = { ...progress, request: "gone" }; return true; }),
  repeatRequest: vi.fn(async () => { progress = { ...idle }; }),
  removeIfUnused: vi.fn<() => Promise<"removed" | "kept" | "inUse">>(async () => "inUse"),
  removeUnusedPairingChats: vi.fn(async () => undefined),
};
const onEnd = vi.fn<(view: Readonly<PairingView>) => void>();
let logged: string[];

const start = (options: { since?: number; isOwnAccount?: boolean } = {}) =>
  createPairingSession({ address: COMPUTER, code: CODE }, { ...options, chat: chat as unknown as typeof PairingChat, onEnd });
/** Up to the question being on its way. */
const ask = async () => {
  const session = start();
  void session.confirm();
  await vi.advanceTimersByTimeAsync(0);
  return session;
};
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1_000);
const answers = (answer: PairingProgress["answer"], computer: PairingProgress["computer"] = "here") => {
  progress = { ...idle, request: "sent", computer, answer };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  progress = { ...idle };
  chat.openPairingChat.mockResolvedValue(ROOM);
  chat.whereIsComputer.mockReturnValue("invited");
  chat.removeIfUnused.mockResolvedValue("inUse");
  logged = [];
  for (const level of ["error", "warn", "info", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(" ")); });
  }
});
afterEach(() => {
  expect(logged.join("\n")).not.toContain(CODE);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("before the person agrees", () => {
  it("does nothing at all", async () => {
    const { view } = start();
    await seconds(60);
    expect(view).toMatchObject({ phase: "confirm", computer: COMPUTER });
    expect(chat.openPairingChat).not.toHaveBeenCalled();
  });

  it("never shows the code to screens", async () => {
    const session = start();
    expect(JSON.stringify(session)).not.toContain(CODE);
    void session.confirm();
    await seconds(1);
    expect(JSON.stringify(session.view)).not.toContain(CODE);
  });

  it("makes no chat for a code that is too old by then", async () => {
    const session = start();
    await seconds(301);
    await session.confirm();
    expect(session.view).toMatchObject({ phase: "failed", failure: "late", canRepeat: false });
    expect(chat.openPairingChat).not.toHaveBeenCalled();
  });

  it("counts the time a code waited for the sign-in", async () => {
    const minutes = 60_000;
    expect(start({ since: Date.now() - 4 * minutes }).view.phase).toBe("confirm");
    const old = start({ since: Date.now() - 5 * minutes });
    expect(old.view).toMatchObject({ phase: "failed", failure: "late" });
    await old.confirm();
    expect(chat.openPairingChat).not.toHaveBeenCalled();
  });

  it("goes nowhere when Bastywin runs under the same account", async () => {
    const session = start({ isOwnAccount: true });
    expect(session.view).toMatchObject({ phase: "failed", failure: "ownAccount", canRepeat: false });
    await session.confirm();
    await session.repeat();
    expect(chat.openPairingChat).not.toHaveBeenCalled();
  });
});

describe("the way to the answer", () => {
  it("sends the code once to the chat with this computer, good for five minutes from the scan", async () => {
    const scannedAt = Date.now();
    const session = start();
    await seconds(20);
    void session.confirm();
    void session.confirm();
    await seconds(3);
    expect(chat.openPairingChat).toHaveBeenCalledTimes(1);
    expect(chat.openPairingChat).toHaveBeenCalledWith(COMPUTER);
    expect(chat.askComputer).toHaveBeenCalledTimes(1);
    expect(chat.askComputer).toHaveBeenCalledWith(ROOM, COMPUTER, CODE, scannedAt + 5 * MINUTE);
  });

  it("goes from sending to waiting to connected", async () => {
    const { view } = await ask();
    expect(view).toMatchObject({ phase: "sending", roomId: ROOM, isComputerHere: false });
    progress = { ...idle, waitsForKeys: true };
    await seconds(1);
    expect(view).toMatchObject({ phase: "sending", waitsForKeys: true });
    answers(null, "invited");
    await seconds(1);
    expect(view).toMatchObject({ phase: "waiting", isComputerHere: false });
    answers(null);
    await seconds(1);
    expect(view).toMatchObject({ phase: "waiting", isComputerHere: true });
    answers({ answer: "ok", sentence: "Go ahead." });
    await seconds(1);
    expect(view).toMatchObject({ phase: "connected", failure: null });
    expect(onEnd).toHaveBeenCalledTimes(1);

    chat.readPairingProgress.mockClear();
    await seconds(60);
    expect(chat.readPairingProgress).not.toHaveBeenCalled();
    expect(chat.removeIfUnused).not.toHaveBeenCalled();
  });

  it("waits for a new chat to arrive before it asks", async () => {
    chat.whereIsComputer.mockReturnValue(null);
    const { view } = await ask();
    await seconds(3);
    expect(view.phase).toBe("chat");
    chat.whereIsComputer.mockReturnValue("invited");
    await seconds(1);
    expect(chat.askComputer).toHaveBeenCalledTimes(1);
  });

  it("leaves the waiting to the outbox when the new chat does not arrive", async () => {
    chat.whereIsComputer.mockReturnValue(null);
    await ask();
    await seconds(21);
    expect(chat.askComputer).toHaveBeenCalledTimes(1);
  });

  it("does not call it a failure while nobody has clicked Allow yet", async () => {
    const { view } = await ask();
    answers(null);
    await seconds(4 * 60);
    expect(view).toMatchObject({ phase: "waiting", failure: null, isSlow: true });
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("survives a look at the chat that goes wrong", async () => {
    const { view } = await ask();
    chat.readPairingProgress.mockRejectedValueOnce(new Error("database busy"));
    answers({ answer: "ok", sentence: "" });
    await seconds(2);
    expect(view.phase).toBe("connected");
  });
});

describe("a refusal", () => {
  it.each(["expired", "refused", "used", "wrong", "other"] as const)("shows %s with the words of the computer", async (reason) => {
    const { view } = await ask();
    answers({ answer: reason, sentence: "Its own words." });
    await seconds(1);
    expect(view).toMatchObject({ phase: "failed", failure: reason, sentence: "Its own words.", canRepeat: false });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("removes the chat once the computer has left it, and not again and again", async () => {
    await ask();
    answers({ answer: "expired", sentence: "" });
    await seconds(3);
    expect(chat.removeIfUnused).toHaveBeenCalledWith(ROOM);
    chat.removeIfUnused.mockResolvedValue("removed");
    await seconds(1);
    chat.removeIfUnused.mockClear();
    await seconds(600);
    expect(chat.removeIfUnused).not.toHaveBeenCalled();
  });

  it("cleans up behind earlier attempts too, at the start and at the end", async () => {
    await ask();
    expect(chat.removeUnusedPairingChats).toHaveBeenCalledTimes(1);
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    expect(chat.removeUnusedPairingChats).toHaveBeenCalledTimes(2);
    expect(chat.removeUnusedPairingChats).toHaveBeenLastCalledWith(ROOM);
  });

  it("stops looking after some minutes when the computer stays", async () => {
    await ask();
    answers({ answer: "refused", sentence: "" });
    await seconds(6 * 60);
    chat.readPairingProgress.mockClear();
    await seconds(60);
    expect(chat.readPairingProgress).not.toHaveBeenCalled();
  });

  it("still takes a yes that comes after it", async () => {
    const { view } = await ask();
    answers({ answer: "expired", sentence: "for an older code" });
    await seconds(2);
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    expect(view).toMatchObject({ phase: "connected", failure: null, sentence: "" });
  });
});

describe("when the answer does not come", () => {
  it("waits several minutes, says so, and still takes a late yes", async () => {
    const { view } = await ask();
    answers(null);
    await seconds(5 * 60 + 3);
    expect(view).toMatchObject({ phase: "failed", failure: "noAnswer", canRepeat: false });
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    expect(view.phase).toBe("connected");
  });

  it("notices a computer that left without a word", async () => {
    const { view } = await ask();
    answers(null, "gone");
    await seconds(8);
    expect(view.phase).toBe("waiting");
    await seconds(5);
    expect(view).toMatchObject({ phase: "failed", failure: "left" });
  });

  it("lets the last words of a computer that left arrive", async () => {
    const { view } = await ask();
    answers(null, "gone");
    await seconds(8);
    answers({ answer: "used", sentence: "" }, "gone");
    await seconds(1);
    expect(view.failure).toBe("used");
  });

  it("says the code is too old when the outbox took it out unsent", async () => {
    const { view } = await ask();
    progress = { ...idle, request: "gone" };
    await seconds(1);
    expect(view).toMatchObject({ phase: "failed", failure: "late", canRepeat: false });
    expect(chat.removeIfUnused).toHaveBeenCalledWith(ROOM);
  });
});

describe("again with the same code", () => {
  it("opens the chat again after a failure of the network", async () => {
    chat.openPairingChat.mockRejectedValueOnce(new Error("offline"));
    const { view, repeat } = await ask();
    expect(view).toMatchObject({ phase: "failed", failure: "noChat", canRepeat: true });
    void repeat();
    await seconds(1);
    expect(view.phase).toBe("sending");
    expect(chat.askComputer).toHaveBeenCalledWith(ROOM, COMPUTER, CODE, expect.any(Number));
  });

  it("sends the same question again that the outbox gave up", async () => {
    const { view, repeat } = await ask();
    progress = { ...idle, request: "failed" };
    await seconds(1);
    expect(view).toMatchObject({ phase: "failed", failure: "notSent", canRepeat: true });
    await repeat();
    await seconds(1);
    expect(view.phase).toBe("sending");
    expect(chat.askComputer).toHaveBeenCalledTimes(1);
  });

  it("goes on by itself when the outbox does", async () => {
    const { view } = await ask();
    progress = { ...idle, request: "failed" };
    await seconds(1);
    answers(null);
    await seconds(1);
    expect(view.phase).toBe("waiting");
  });

  it("is over with the time of the code", async () => {
    const { view, repeat } = await ask();
    progress = { ...idle, request: "failed" };
    await seconds(5 * 60 + 2);
    expect(chat.takeBackRequest).toHaveBeenCalled();
    expect(view).toMatchObject({ failure: "late", canRepeat: false });
    await repeat();
    expect(chat.repeatRequest).not.toHaveBeenCalled();
  });
});

describe("stopped by the person", () => {
  it("takes the code out of the outbox and the new chat off the list", async () => {
    const { view, stop } = await ask();
    stop();
    await seconds(5);
    expect(chat.takeBackRequest).toHaveBeenCalledTimes(1);
    expect(chat.removeIfUnused).toHaveBeenCalledWith(ROOM);
    expect(view.phase).toBe("sending");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("sends nothing when it was stopped while the chat was being made", async () => {
    let opened = (_: string) => {};
    chat.openPairingChat.mockReturnValueOnce(new Promise((resolve) => { opened = resolve; }));
    const { stop } = await ask();
    stop();
    opened(ROOM);
    await seconds(2);
    expect(chat.askComputer).not.toHaveBeenCalled();
    expect(chat.removeIfUnused).toHaveBeenCalledWith(ROOM);
  });

  it("takes a question back that was being written at that moment", async () => {
    let written = () => {};
    chat.askComputer.mockImplementationOnce((roomId, computer) => new Promise((resolve) => {
      written = () => resolve({ roomId, computer, clientId: "c1", knownAnswers: new Set<string>() });
    }));
    const { stop } = await ask();
    stop();
    written();
    await seconds(1);
    expect(chat.takeBackRequest).toHaveBeenCalledWith(expect.objectContaining({ clientId: "c1" }));
  });

  it("changes nothing about a connection that exists", async () => {
    const { stop } = await ask();
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    stop();
    await seconds(1);
    expect(chat.takeBackRequest).not.toHaveBeenCalled();
    expect(chat.removeIfUnused).not.toHaveBeenCalled();
  });

  it("is safe before anything was started", async () => {
    const { stop, confirm, view } = start();
    stop();
    await confirm();
    await seconds(1);
    expect(chat.openPairingChat).not.toHaveBeenCalled();
    expect(chat.removeIfUnused).not.toHaveBeenCalled();
    expect(view.phase).toBe("confirm");
  });
});

describe("when the screen is closed", () => {
  it("takes that for a no as long as the computer does not have the code", async () => {
    const early = start();
    early.leave();
    await early.confirm();
    expect(chat.openPairingChat).not.toHaveBeenCalled();

    const sending = await ask();
    sending.leave();
    await seconds(1);
    expect(chat.takeBackRequest).toHaveBeenCalledTimes(1);
  });

  it("takes the code back that the outbox gave up", async () => {
    const { leave } = await ask();
    progress = { ...idle, request: "failed" };
    await seconds(1);
    leave();
    await seconds(1);
    expect(chat.takeBackRequest).toHaveBeenCalledTimes(1);
  });

  it("goes on waiting for the click on the computer", async () => {
    const { view, leave } = await ask();
    answers(null);
    await seconds(1);
    leave();
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    expect(view.phase).toBe("connected");
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(chat.takeBackRequest).not.toHaveBeenCalled();
  });

  it("still removes the chat of a refused attempt", async () => {
    const { leave } = await ask();
    answers({ answer: "wrong", sentence: "" });
    await seconds(1);
    leave();
    chat.removeIfUnused.mockClear();
    await seconds(2);
    expect(chat.removeIfUnused).toHaveBeenCalledWith(ROOM);
  });
});

describe("the same code again", () => {
  const same = { address: COMPUTER, code: CODE };

  it("belongs to the attempt that is still open", async () => {
    const session = await ask();
    expect(session.isFor({ ...same })).toBe(true);
    expect(session.isFor({ ...same, code: "zzz_-fGh1jKlMnOpQrStUw" })).toBe(false);
    expect(session.isFor({ ...same, address: "POther567890123456789012345678901" })).toBe(false);
    answers({ answer: "ok", sentence: "" });
    await seconds(1);
    expect(session.isFor(same)).toBe(true);
  });

  it("starts anew after a refusal and after a stop", async () => {
    const refused = await ask();
    answers({ answer: "refused", sentence: "" });
    await seconds(1);
    expect(refused.isFor(same)).toBe(false);

    const stopped = start();
    stopped.stop();
    expect(stopped.isFor(same)).toBe(false);
  });
});
