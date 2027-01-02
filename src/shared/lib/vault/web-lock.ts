/** One writer at a time across the tabs of a browser. Without the Web Locks API
 *  (old WebViews, tests) there is only one page anyway. */
export function withVaultLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks?.request) return task();
  return locks.request("forta-chat:vault", task) as Promise<T>;
}
