/** Without the vault itself: a page without a PIN must not load it. Import
 *  `./vault`, `./migration` and the rest directly, behind the lock. */
export {
  clearStorageButVault,
  currentVault,
  isVaultOn,
  isVaultStored,
  resetCurrentVaultForTests,
  setCurrentVault,
  touchVault,
  vaultRevision,
} from "./current-vault";
export { PLAIN_SESSIONS_KEY, secretStorage } from "./secret-storage";
export { vaultDisk } from "./vault-disk";
export { VAULT_KEY } from "./vault-keys";
