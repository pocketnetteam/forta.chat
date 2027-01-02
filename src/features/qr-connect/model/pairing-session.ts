import { reactive, readonly } from "vue";
import { PAIRING_CODE_TTL_MS, type PairingRefusal } from "@/shared/lib/bastywin-pair";
import type { PairingTarget } from "@/shared/lib/parse-invite-url";
import * as pairingChat from "../lib/pairing-chat";
import type { PairingProgress, PairingRequest } from "../lib/pairing-chat";

/**
 * One attempt to connect to Bastywin on a computer: from the scanned code to the
 * computer's answer. Nothing happens before `confirm`. It goes on when the
 * screen is closed after the code was sent: the answer needs a click on the
 * computer, which may take minutes.
 *
 * The code stays in here and in the outbox. It is not in `view`: that is what
 * screens, logs and bug reports can see.
 */

export type PairingPhase =
  | "confirm"
  /** The private chat is being found or made. */
  | "chat"
  /** The code is in the outbox. */
  | "sending"
  /** The code is there: somebody must click Allow on the computer. */
  | "waiting"
  | "connected"
  | "failed";

export type PairingFailure =
  | PairingRefusal
  /** Bastywin runs under this very account: there is nobody to write to. */
  | "ownAccount"
  /** The private chat could not be opened. */
  | "noChat"
  /** The outbox gave the code up. */
  | "notSent"
  /** The code was too old before it could be sent. */
  | "late"
  /** The computer left the chat without an answer. */
  | "left"
  | "noAnswer";

export interface PairingView {
  /** The account Bastywin uses on the computer. */
  computer: string;
  phase: PairingPhase;
  failure: PairingFailure | null;
  /** The computer's own words about its refusal. */
  sentence: string;
  roomId: string | null;
  isComputerHere: boolean;
  waitsForKeys: boolean;
  /** This step takes longer than usual. */
  isSlow: boolean;
  /** The same code can still be used. */
  canRepeat: boolean;
}

const STEP_MS = 1_000;
const SLOW_MS = 15_000;
/** /sync brings a new chat within a second or two; the outbox can wait for it too. */
const NEW_CHAT_MS = 20_000;
/** The last words of a computer that left may still be on their way. */
const LAST_WORDS_MS = 10_000;
const ANSWER_MS = 5 * 60_000;
/** After a failure: a late "yes" still counts, and a dead chat is cleaned up. */
const AFTERMATH_MS = 5 * 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

interface PairingOptions {
  chat?: typeof pairingChat;
  /** When the code arrived: it may have waited until somebody was signed in. */
  since?: number;
  isOwnAccount?: boolean;
  /** Connected, or failed for whatever reason. */
  onEnd?: (view: Readonly<PairingView>) => void;
}

export type PairingSession = ReturnType<typeof createPairingSession>;

export function createPairingSession(target: PairingTarget, options: PairingOptions = {}) {
  const { chat = pairingChat, since = Date.now(), isOwnAccount = false, onEnd } = options;
  const expiresAt = since + PAIRING_CODE_TTL_MS;
  let request: PairingRequest | null = null;
  /** Counts attempts: what an earlier one still does no longer matters. */
  let attempt = 0;
  let isStopped = false;
  let phaseSince = Date.now();
  let goneSince = 0;

  const isLate = () => Date.now() >= expiresAt;
  const isOver = (current: number) => current !== attempt;

  const refusal: PairingFailure | null = isOwnAccount ? "ownAccount" : isLate() ? "late" : null;
  const view = reactive<PairingView>({
    computer: target.address, phase: refusal ? "failed" : "confirm", failure: refusal, sentence: "", roomId: null,
    isComputerHere: false, waitsForKeys: false, isSlow: false, canRepeat: false,
  });

  const enter = (phase: PairingPhase) => {
    if (view.phase !== phase) phaseSince = Date.now();
    Object.assign(view, { phase, failure: null, sentence: "", canRepeat: false });
  };

  const fail = (failure: PairingFailure, sentence = "") => {
    if (view.phase === "failed" && view.failure === failure) return;
    enter("failed");
    const canRepeat = (failure === "noChat" || failure === "notSent") && !isLate();
    Object.assign(view, { failure, sentence, canRepeat });
    onEnd?.(view);
  };

  /** What the chat says now. */
  const apply = (progress: PairingProgress) => {
    view.isComputerHere = progress.computer === "here";
    view.waitsForKeys = progress.waitsForKeys;
    goneSince = progress.computer === "gone" ? goneSince || Date.now() : 0;

    if (progress.answer?.answer === "ok") {
      enter("connected");
      onEnd?.(view);
    } else if (progress.answer) fail(progress.answer.answer, progress.answer.sentence);
    else if (view.phase === "failed" && view.failure !== "notSent") return;
    else if (progress.request === "gone") fail("late");
    else if (progress.request === "failed") fail("notSent");
    else if (goneSince && Date.now() - goneSince > LAST_WORDS_MS) fail("left");
    else if (progress.request === "waiting") enter("sending");
    else {
      enter("waiting");
      if (Date.now() - phaseSince > ANSWER_MS) fail("noAnswer");
    }
  };

  /** One look at the chat. False when there is nothing more to wait for. */
  const step = async (current: number, asked: PairingRequest): Promise<boolean> => {
    // The outbox does the same, but only when it gets to it.
    if (isLate() && (view.phase === "sending" || view.canRepeat)) await chat.takeBackRequest(asked);
    const progress = await chat.readPairingProgress(asked);
    if (isOver(current)) return false;
    apply(progress);
    view.isSlow = view.phase !== "failed" && Date.now() - phaseSince > SLOW_MS;
    if (view.phase !== "failed") return view.phase !== "connected";
    if (view.canRepeat) return true;
    // The computer leaves a moment after its refusal; then the chat is of no use.
    return await chat.removeIfUnused(asked.roomId) === "inUse" && Date.now() - phaseSince < AFTERMATH_MS;
  };

  const follow = async (current: number, asked: PairingRequest) => {
    let goesOn = true;
    while (goesOn && !isOver(current)) {
      try {
        goesOn = await step(current, asked);
      } catch (e) {
        console.warn("[pairing] could not look at the chat:", e);
      }
      if (goesOn) await sleep(STEP_MS);
    }
    // The computer had not left the chat of an earlier attempt when this one began.
    if (!isOver(current)) await chat.removeUnusedPairingChats(asked.roomId);
  };

  const run = async (current: number) => {
    const roomId = await chat.openPairingChat(target.address);
    view.roomId = roomId;
    void chat.removeUnusedPairingChats(roomId);
    for (let waited = 0; !chat.whereIsComputer(roomId, target.address) && waited < NEW_CHAT_MS; waited += STEP_MS) {
      view.isSlow = waited > SLOW_MS;
      await sleep(STEP_MS);
    }
    if (isLate() && !isOver(current)) fail("late");
    if (isLate() || isOver(current)) return void chat.removeIfUnused(roomId);

    request = await chat.askComputer(roomId, target.address, target.code, expiresAt);
    if (isOver(current)) return cleanUp();
    enter("sending");
    await follow(current, request);
  };

  /** The person agreed: only now anything is created or sent. */
  const confirm = async () => {
    if (isStopped || (view.phase !== "confirm" && view.failure !== "noChat")) return;
    if (isLate()) return fail("late");
    const current = ++attempt;
    enter("chat");
    try {
      await run(current);
    } catch (e) {
      console.warn("[pairing] stopped:", e);
      if (!isOver(current)) fail("noChat");
    }
  };

  /** Once more with the same code, while it is good. */
  const repeat = async () => {
    if (!view.canRepeat) return;
    if (isLate()) return fail("late");
    if (!request) return confirm();
    enter("sending");
    await chat.repeatRequest(request).catch((e) => console.warn("[pairing] not repeated:", e));
  };

  const cleanUp = async () => {
    const { roomId } = view;
    if (!roomId) return;
    try {
      if (request) await chat.takeBackRequest(request);
      await chat.removeIfUnused(roomId);
    } catch (e) {
      console.warn("[pairing] not cleaned up:", e);
    }
  };

  /** Forget the attempt. A code still in the outbox does not go out any more. */
  function stop(): void {
    if (isStopped) return;
    isStopped = true;
    attempt++;
    if (view.phase !== "connected") void cleanUp();
  }

  /** The screen was closed. As long as the computer does not have the code that
   *  means no. After that its answer still counts, whenever it comes. */
  function leave(): void {
    if (["confirm", "chat", "sending"].includes(view.phase) || view.canRepeat) stop();
  }

  /** The code of this attempt, scanned or opened once more. */
  function isFor(other: PairingTarget): boolean {
    return !isStopped && (view.phase !== "failed" || view.canRepeat)
      && other.address === target.address && other.code === target.code;
  }

  return { view: readonly(view) as Readonly<PairingView>, confirm, repeat, leave, stop, isFor };
}
