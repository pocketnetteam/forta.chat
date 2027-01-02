/**
 * Wraps a promise with a timeout. Rejects with a descriptive error if
 * the promise does not settle within `ms` milliseconds.
 *
 * Note: does NOT cancel the underlying operation — it continues running
 * in the background. Safe when the caller reloads the page on error.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);

    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Runs `work` for at most `ms`, and stops it then: unlike withTimeout, `work`
 * gets a signal that is aborted at the deadline, or together with `outer`. The
 * promise settles at that moment even if `work` cannot be interrupted, so
 * whatever arrives later is not used.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
  outer?: AbortSignal,
): Promise<T> {
  const cancelled = () => new DOMException(`${label} cancelled`, "AbortError");
  if (outer?.aborted) throw cancelled();

  const controller = new AbortController();
  let release = () => {};
  const deadline = new Promise<never>((_, reject) => {
    const stop = (reason: Error) => {
      controller.abort();
      reject(reason);
    };
    const onOuterAbort = () => stop(cancelled());
    const timer = setTimeout(() => stop(new Error(`${label} timed out after ${ms}ms`)), ms);
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    release = () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    };
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    release();
  }
}
