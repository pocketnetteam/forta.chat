import { normalizePin } from "./crypto";
import type { PinInput } from "./vault-format";

export const PIN_DIGITS = 6;
export const PIN_MAX_LENGTH = 64;

export const isSixDigits = (pin: string): boolean => /^[0-9]{6}$/.test(pin);

export const pinInputOf = (pin: string): PinInput => (isSixDigits(pin) ? "digits6" : "any");

export type PinProblem = "too-short" | "too-long" | "too-simple";

/** 123456, 654321, 111111, 121212, 123123: the first PINs anybody tries. */
function isSimple(pin: string): boolean {
  if (new Set(pin).size <= 2) return true;
  const codes = [...pin].map((c) => c.charCodeAt(0));
  const steps = codes.slice(1).map((c, i) => c - codes[i]);
  if (steps.every((s) => s === steps[0]) && Math.abs(steps[0]) <= 1) return true;
  const half = pin.length / 2;
  return Number.isInteger(half) && pin.slice(0, half) === pin.slice(half);
}

export function pinProblem(pin: string): PinProblem | null {
  const normalized = normalizePin(pin);
  if (normalized.length < PIN_DIGITS) return "too-short";
  if (normalized.length > PIN_MAX_LENGTH) return "too-long";
  return isSimple(normalized) ? "too-simple" : null;
}
