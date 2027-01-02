/**
 * Ask for the PIN in the middle of the app: before hidden chats or a private key
 * are shown to whoever holds the unlocked device. The dialog is in
 * features/app-lock, which is there as long as a PIN is set.
 */
import { shallowRef } from "vue";
import { isVaultOn } from "@/shared/lib/vault";

export interface PinPrompt {
  title: string;
  answer(isRight: boolean): void;
}

export const pinPrompt = shallowRef<PinPrompt | null>(null);

let lastEntry = Number.NEGATIVE_INFINITY;
/** A right PIN was entered just now, here or on the lock screen. */
export const notePinEntry = (): void => { lastEntry = performance.now(); };

/**
 * True at once without a PIN. `since` (a time of `performance.now()`): a PIN
 * entered after it counts, for what somebody had tapped before the lock screen
 * asked for it.
 */
export function confirmPin(title: string, { since = Number.POSITIVE_INFINITY } = {}): Promise<boolean> {
  if (!isVaultOn() || lastEntry >= since) return Promise.resolve(true);
  pinPrompt.value?.answer(false);
  return new Promise((resolve) => {
    pinPrompt.value = {
      title,
      answer(isRight) {
        pinPrompt.value = null;
        resolve(isRight);
      },
    };
  });
}
