/**
 * The steps of setting, changing and removing a PIN. Nothing changes before the
 * last step, so every one of them can be left at any time.
 */
import { computed, onScopeDispose, ref } from "vue";
import { useI18n } from "@/shared/lib/i18n";
import { currentVault } from "@/shared/lib/vault";
import { normalizePin } from "@/shared/lib/vault/crypto";
import { pinProblem } from "@/shared/lib/vault/pin-policy";
import {
  changePin,
  checkPin,
  removeAccountPin,
  setAccountPin,
  setFirstPin,
  turnPinOff,
  type PinChange,
} from "./pin-manager";
import { usePinWait } from "./use-pin-wait";

export type PinTask = "set" | "change" | "off" | "account" | "account-off";
export type PinStep = "keys" | "account" | "current" | "new" | "repeat";

const FIRST_STEP: Record<PinTask, PinStep> = {
  set: "keys",
  change: "current",
  off: "current",
  account: "account",
  "account-off": "current",
};
const PROBLEM_TEXT = {
  "too-short": "pin.tooShort",
  "too-long": "pin.tooLong",
  "too-simple": "pin.tooSimple",
} as const;
/** The current PIN is all they need. */
const isShort = (task: PinTask): boolean => task === "off" || task === "account-off";

export function usePinTask(task: PinTask, onDone: () => void) {
  const { t } = useI18n();
  const step = ref<PinStep>(FIRST_STEP[task]);
  const isBusy = ref(false);
  const message = ref("");
  const { start: startWait, isWaiting, timeLeft } = usePinWait();

  let current = "";
  let next = "";
  let address = "";
  const forget = (): void => { current = next = ""; };
  onScopeDispose(forget);

  function go(to: PinStep, error = ""): void {
    step.value = to;
    message.value = error;
  }

  const operation = (): Promise<PinChange> => {
    switch (task) {
      case "set": return setFirstPin(next).then(() => ({ kind: "done" }));
      case "change": return changePin(current, next);
      case "off": return turnPinOff(current);
      case "account": return setAccountPin(current, address, next);
      case "account-off": return removeAccountPin(current);
    }
  };

  /** `isWrong`: show it on the entry. */
  async function run(work: () => Promise<PinChange>, onRight: () => void): Promise<{ isWrong: boolean }> {
    isBusy.value = true;
    message.value = "";
    try {
      const result = await work();
      switch (result.kind) {
        case "done":
          onRight();
          break;
        case "taken":
          go("new", t(currentVault()?.scope === "main" ? "pin.mustDiffer" : "pin.taken"));
          return { isWrong: true };
        case "wrong":
          go("current", t("pin.wrong"));
          startWait(result.waitMs);
          return { isWrong: true };
        case "wait":
          go("current");
          startWait(result.waitMs);
      }
    } catch (error) {
      console.warn("[app-lock] a PIN could not be changed:", error instanceof Error ? error.name : "error");
      message.value = t("pin.failed");
    } finally {
      isBusy.value = false;
    }
    return { isWrong: false };
  }

  const finish = (): Promise<{ isWrong: boolean }> => run(operation, () => {
    forget();
    onDone();
  });

  async function submitCurrent(pin: string): Promise<{ isWrong: boolean }> {
    current = pin;
    return isShort(task) ? finish() : run(() => checkPin(pin), () => go("new"));
  }

  function submitNew(pin: string): { isWrong: boolean } {
    const problem = pinProblem(pin);
    if (problem) {
      message.value = t(PROBLEM_TEXT[problem]);
      return { isWrong: true };
    }
    if (task === "account" && normalizePin(pin) === normalizePin(current)) {
      message.value = t("pin.mustDiffer");
      return { isWrong: true };
    }
    next = pin;
    go("repeat");
    return { isWrong: false };
  }

  async function submit(pin: string): Promise<{ isWrong: boolean }> {
    if (isBusy.value) return { isWrong: false };
    if (step.value === "current") return submitCurrent(pin);
    if (step.value === "new") return submitNew(pin);
    if (normalizePin(pin) === normalizePin(next)) return finish();
    next = "";
    go("new", t("pin.mismatch"));
    return { isWrong: true };
  }

  return {
    step,
    isBusy,
    isWaiting,
    error: computed(() => (isWaiting.value && step.value === "current"
      ? t("pin.wait", { time: timeLeft.value })
      : message.value)),
    submit,
    keysConfirmed: () => go("new"),
    chooseAccount: (chosen: string) => {
      address = chosen;
      go("current");
    },
  };
}
