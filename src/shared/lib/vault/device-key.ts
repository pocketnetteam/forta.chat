/**
 * The part of the vault key that never leaves the device. With it, a copy of
 * the storage cannot be guessed on another computer: every try needs this
 * phone's hardware. On Android it is a non-exportable HMAC key in the Keystore
 * (AppLockPlugin.kt); elsewhere there is none and only the PIN protects.
 */

export type DeviceBinding = "none" | "android-keystore";

/** The hardware key is gone for good (Keystore wiped, storage moved to another
 *  phone). No PIN can open the vault any more; that is not a wrong PIN. */
export class DeviceKeyLostError extends Error {
  constructor() {
    super("The device key of the vault is gone");
    this.name = "DeviceKeyLostError";
  }
}

/**
 * Every vault has a hardware key of its own, and making one leaves the others
 * alone: while a PIN is being set or turned off, the vault that a kill brings
 * back may still need its key.
 */
export interface DeviceKey {
  readonly binding: DeviceBinding;
  /** Make a new key: its name, and how many rounds to run. */
  create(): Promise<{ id: string; rounds: number }>;
  /** Run `rounds` chained HMACs over `challenge` inside the hardware. */
  derive(id: string, challenge: Uint8Array<ArrayBuffer>, rounds: number): Promise<Uint8Array<ArrayBuffer>>;
  /** Delete the keys that no vault needs any more. `id`: of the vault that was
   *  just opened; what is younger than a day stays as well. Null: all of them. */
  keepOnly(id: string | null): Promise<void>;
}

export const noDeviceKey: DeviceKey = {
  binding: "none",
  create: async () => ({ id: "", rounds: 0 }),
  derive: async () => {
    throw new DeviceKeyLostError();
  },
  keepOnly: async () => undefined,
};
