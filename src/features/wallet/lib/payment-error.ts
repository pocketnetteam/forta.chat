import type { TranslationKey } from "@/shared/lib/i18n";

/** No money has left with this payment. `key` is the reason, as a text for the person. */
export class PaymentError extends Error {
  constructor(readonly key: TranslationKey, readonly params?: Record<string, string>) {
    super(key);
    this.name = "PaymentError";
  }
}
