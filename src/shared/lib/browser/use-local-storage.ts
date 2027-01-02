import { APP_NAME } from "@/shared/config";
import { secretStorage } from "@/shared/lib/vault";

interface UseLocalStorage<T> {
  setLSValue: (value: T) => void;
  value: T;
}

export function useLocalStorage<T>(
  key: string,
  initialValue?: T
): UseLocalStorage<T> {
  const keyLS = `${APP_NAME}:${key}`;

  const valueLS = window.localStorage.getItem(keyLS);
  const value: T = valueLS ? JSON.parse(valueLS) : initialValue;

  function setLSValue(value: T): void {
    window.localStorage.setItem(keyLS, JSON.stringify(value));
  }

  return { setLSValue, value };
}

/** The same for values that say something about an account: with a PIN they are
 *  kept in the vault, apart for each PIN (see secret-storage.ts). */
export function useSecretStorage<T>(key: string, initialValue: T): UseLocalStorage<T> {
  const keyLS = `${APP_NAME}:${key}`;
  const stored = secretStorage.getItem(keyLS);
  return {
    value: stored ? (JSON.parse(stored) as T) : initialValue,
    setLSValue: (value) => secretStorage.setItem(keyLS, JSON.stringify(value)),
  };
}
