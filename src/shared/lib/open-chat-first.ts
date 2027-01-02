/**
 * An opened chat goes before the work that can wait.
 *
 * For seconds after a start the SDK reads its saved copy of the account. A chat
 * opened meanwhile shares the processor and the database with it, and got its
 * messages at half the speed. That work pauses here while the opened chat reads,
 * decrypts or stores messages.
 */
import { withTimeout } from "./with-timeout";

/** The longest pause for one piece of work of the opened chat. */
export const MAX_PAUSE_MS = 1_500;

const running = new Set<Promise<void>>();

/** The caller still handles the failure of its work. */
export function openChatFirst(work: Promise<unknown>): void {
  const done: Promise<void> = withTimeout(work, MAX_PAUSE_MS, "opened chat")
    .then(() => {}, () => {})
    .then(() => { running.delete(done); });
  running.add(done);
}

/** Resolves when the opened chat needs nothing more. */
export async function afterOpenChat(): Promise<void> {
  while (running.size > 0) await Promise.all([...running]);
}
