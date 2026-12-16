import { createKeyPairAsync } from "@/entities/auth/model/key-pair-async";
import { createKeyPair } from "@/entities/auth/model/key-pair";

const PRIVATE_QR_PREFIX = "private:";
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const WIF_KEY = /^[1-9A-HJ-NP-Za-km-z]{51,52}$/;

/** Local payload only. Never include a credential in an error or diagnostic. */
export function createLoginQrPayload(privateKey: string): string {
  return PRIVATE_QR_PREFIX + bitcoin.ECPair.fromPrivateKey(createKeyPair(privateKey).privateKey).toWIF();
}

export async function parseLoginQrPayload(payload: string): Promise<string> {
  if (!payload.startsWith(PRIVATE_QR_PREFIX) || payload.length > 512) {
    throw new Error("Invalid login QR");
  }
  const credential = payload.slice(PRIVATE_QR_PREFIX.length).trim();
  // Buffer.from(hex) accepts trailing garbage; reject it before the legacy parser.
  if (!HEX_KEY.test(credential) && !WIF_KEY.test(credential) &&
      !bitcoin.bip39.validateMnemonic(credential)) {
    throw new Error("Invalid login QR");
  }
  try {
    await createKeyPairAsync(credential);
    return credential;
  } catch {
    throw new Error("Invalid login QR");
  }
}
