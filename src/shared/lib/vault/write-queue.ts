/**
 * The writes of an open vault: one after the other, each under the lock that the
 * tabs of a browser share, and with the latest there is in front of it.
 *
 * There are two kinds. Changes of a ring (`add`) build on each other and must all
 * get to the disk: one that fails stays first in line and is tried again before
 * anything after it. The records of the accounts (`saveRest`) are written as they
 * are by then, soon after a change or at once with `flush`.
 */
import { VaultChangedError, type VaultStorage } from "./vault-disk";
import { withVaultLock } from "./web-lock";

type Task = () => Promise<void>;

const SAVE_DELAY_MS = 250;

export class WriteQueue {
  /** Something could not be written, usually for want of space. */
  onFailed: (() => void) | null = null;
  private line: Task[] = [];
  private last: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Since everything was last on the disk. */
  private error: unknown = null;

  constructor(
    private readonly storage: VaultStorage,
    /** While the keys for it are missing, the line waits. */
    private readonly hasKeys: () => boolean,
    private readonly saveRest: Task,
  ) {}

  add(change: Task): void {
    this.line.push(change);
    void this.run(() => this.writeLine());
  }

  saveSoon(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.run(() => this.saveAll());
    }, SAVE_DELAY_MS);
  }

  /** Resolves when everything changed so far is on the disk; rejects when it is not. */
  async flush(): Promise<void> {
    this.stopTimer();
    await this.run(() => this.saveAll());
    if (this.error) throw this.error;
  }

  /** What is new, and what could not be written before. */
  async saveAll(): Promise<void> {
    await this.writeLine();
    await this.saveRest();
    this.error = null;
  }

  /** In its turn. A failure is told, not thrown. */
  run(task: Task): Promise<void> {
    this.last = this.last.then(() => this.locked(task)).catch((error: unknown) => {
      this.error = error;
      console.warn("[vault] a change could not be saved:", error instanceof Error ? error.name : "error");
      // A page whose vault has changed is about to start anew.
      if (!(error instanceof VaultChangedError)) this.onFailed?.();
    });
    return this.last;
  }

  /** In its turn as well, but a failure is the caller's. `isReading`: the task writes nothing. */
  exclusive<T>(task: () => Promise<T>, { isReading = false } = {}): Promise<T> {
    const result = this.last.then(() => this.locked(task, isReading));
    this.last = result.then(() => undefined, () => undefined);
    return result;
  }

  /** The same, once everything changed so far is on the disk. */
  settled<T>(task: () => Promise<T>): Promise<T> {
    this.stopTimer();
    return this.exclusive(async () => {
      await this.saveAll();
      return task();
    });
  }

  /** When everything up to now is written, or has failed. */
  afterwards(task: () => void): void { this.last = this.last.then(task); }

  /** Forget what has not been written. */
  clear(): void {
    this.stopTimer();
    this.line = [];
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private locked<T>(task: () => Promise<T>, isReading = false): Promise<T> {
    return withVaultLock(async () => {
      await this.storage.catchUp().catch((error: unknown) => {
        // A full disk can keep the copies apart. Then nothing is written, but a PIN still opens the vault.
        if (!isReading || error instanceof VaultChangedError) throw error;
      });
      return task();
    });
  }

  private async writeLine(): Promise<void> {
    while (this.line.length > 0 && this.hasKeys()) {
      await this.line[0]();
      this.line.shift();
    }
  }
}
