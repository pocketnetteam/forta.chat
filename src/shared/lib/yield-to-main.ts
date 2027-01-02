/**
 * Yield control to the main thread so the browser can process
 * pending paint, input events, and other high-priority tasks.
 * Uses scheduler.yield() -> MessageChannel -> setTimeout(0) fallback.
 */
export function yieldToMain(): Promise<void> {
  // 1. scheduler.yield() — best option (Chrome 115+)
  const g = globalThis as Record<string, unknown>;
  const sched = g.scheduler as Record<string, unknown> | undefined;
  if (
    typeof sched !== 'undefined' &&
    typeof sched?.yield === 'function'
  ) {
    return (sched.yield as () => Promise<void>)();
  }

  // 2. MessageChannel — yields after microtasks but before setTimeout
  if (typeof MessageChannel !== 'undefined') {
    return new Promise<void>((resolve) => {
      const mc = new MessageChannel();
      mc.port1.onmessage = () => {
        mc.port1.close();
        resolve();
      };
      mc.port2.postMessage(undefined);
    });
  }

  // 3. setTimeout(0) — universal fallback
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * A turn for everybody else, database answers included. `yieldToMain()` comes
 * back before those: it only lets taps and frames in between.
 */
export function letOthersWork(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

/**
 * Returns a function that yields to main every `n` calls.
 * Use in hot loops: const maybeYield = yieldEveryN(5);
 * then `await maybeYield()` inside the loop.
 */
export function yieldEveryN(n: number): () => Promise<void> {
  let counter = 0;
  const resolved = Promise.resolve();

  return () => {
    counter++;
    if (counter >= n) {
      counter = 0;
      return yieldToMain();
    }
    return resolved;
  };
}
