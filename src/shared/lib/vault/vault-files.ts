/**
 * Where the system under the page keeps files for the vault: Android
 * (plugins/applock/VaultFiles.kt) and the desktop app (electron/vault-files.cjs).
 */
export type VaultFileName = "vault" | "snapshot";

export interface VaultFiles {
  /** Null: there is none. Rejects when there is one that cannot be read. */
  read(name: VaultFileName): Promise<string | null>;
  /** The whole file, on the disk when it resolves. If it rejects, the old one is
   *  still there. Null deletes it. */
  write(name: VaultFileName, text: string | null): Promise<void>;
}

/** What Android puts into the page: see VaultPort.kt. */
export interface VaultPort {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

declare global {
  interface Window {
    fortaVault?: VaultPort;
  }
}

interface Waiting {
  resolve(text: string | null): void;
  reject(error: Error): void;
}

/**
 * Android. Not a plugin, because a debug build of Capacitor writes into the log
 * whatever a plugin is given: plain keys, and a vault whose PIN could be guessed.
 *
 * A message is `<number> <read|write|delete> <name>`, in the next line the text;
 * the answer `<number> <ok|none|failed>`, in the next line the text.
 */
export class PortFiles implements VaultFiles {
  private readonly waiting = new Map<string, Waiting>();
  private count = 0;

  constructor(private readonly port: VaultPort) {
    port.onmessage = ({ data }) => this.onAnswer(data);
  }

  read(name: VaultFileName): Promise<string | null> { return this.ask(`read ${name}`); }

  async write(name: VaultFileName, text: string | null): Promise<void> {
    await (text === null ? this.ask(`delete ${name}`) : this.ask(`write ${name}`, text));
  }

  private ask(what: string, text = ""): Promise<string | null> {
    const id = String(++this.count);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.port.postMessage(`${id} ${what}\n${text}`);
    });
  }

  private onAnswer(answer: string): void {
    const end = answer.indexOf("\n");
    const [id, result] = answer.slice(0, end).split(" ");
    const text = answer.slice(end + 1);
    const asked = this.waiting.get(id);
    this.waiting.delete(id);
    if (result === "failed") asked?.reject(new Error(`A file of the vault: ${text}`));
    else asked?.resolve(result === "none" ? null : text);
  }
}

/** Null: a browser, an iPhone, or an Android WebView that is too old for it. */
export function systemFiles(): VaultFiles | null {
  if (typeof window === "undefined") return null;
  if (window.fortaVault) return new PortFiles(window.fortaVault);
  const { readVaultFile: read, writeVaultFile: write } = window.electronAPI ?? {};
  return read && write ? { read, write } : null;
}
