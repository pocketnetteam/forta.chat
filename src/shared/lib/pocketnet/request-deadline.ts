/**
 * Bound the whole operation, including body reads. Racing is necessary for
 * CapacitorHttp and older WebViews which cannot abort the underlying request.
 */
export async function withRequestDeadline<T>(
  timeoutMs: number,
  request: (controller?: AbortController) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const cancelled = (): Error => Object.assign(new Error("cancelled"), { code: -1 });
  if (parent?.aborted) throw cancelled();
  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout>;
  let cancel: () => void;
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(cancelled());
      controller?.abort();
    };
    parent?.addEventListener("abort", cancel);
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`timeout after ${timeoutMs}ms`), { code: 408 }));
      controller?.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([request(controller), deadline]);
  } finally {
    clearTimeout(timer!);
    parent?.removeEventListener("abort", cancel!);
  }
}

/** Headers alone do not release an unread error response or a losing hedge. */
export function discardResponse(response: Response, controller?: AbortController): void {
  if (controller) controller.abort();
  else void response.body?.cancel?.().catch(() => undefined);
}
