import { getAddressFromPubKey } from "@/entities/auth/lib/get-address-from-pub-key";
import { createKeyPair } from "@/entities/auth/model/key-pair";

/** How much of the key is enough to show that a copy is at hand. */
export const KEY_TAIL_LENGTH = 6;

/**
 * Whether what was typed shows that the user has this account's key: the
 * recovery phrase, the whole private key in either form, or its last characters.
 */
export function provesSavedKey(typed: string, account: { address: string; privateKey: string }): boolean {
  const text = typed.trim().replace(/\s+/g, " ");
  if (!text || !account.privateKey) return false;
  if (text.length === KEY_TAIL_LENGTH) {
    return account.privateKey.toLowerCase().endsWith(text.toLowerCase()) || wifOf(account.privateKey).endsWith(text);
  }
  try {
    return getAddressFromPubKey(createKeyPair(text.includes(" ") ? text.toLowerCase() : text).publicKey) === account.address;
  } catch {
    return false;
  }
}

function wifOf(privateKey: string): string {
  try {
    return bitcoin.ECPair.fromPrivateKey(createKeyPair(privateKey).privateKey).toWIF() as string;
  } catch {
    return "";
  }
}
