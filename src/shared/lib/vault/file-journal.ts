/**
 * The journal in the apps: files of our own. The system replaces a file as a
 * whole, so a kill, a full disk or a power cut leaves the old one or the new one.
 *
 * The snapshot has a file for itself: it can be megabytes, and the vault is
 * written with every draft.
 */
import type { VaultFileName, VaultFiles } from "./vault-files";
import { VaultWriteError, afterChange, type Journal, type JournalChange, type JournalContent, type VaultState } from "./vault-journal";

interface VaultFile {
  state: VaultState | null;
  entries: Array<[string, string]>;
}

function parse<T>(text: string | null): T | null {
  try {
    return text === null ? null : (JSON.parse(text) as T);
  } catch {
    console.warn("[vault] a file cannot be read"); // the copy in localStorage counts
    return null;
  }
}

export class FileJournal implements Journal {
  readonly keepsPlain = true;

  constructor(private readonly files: VaultFiles) {}

  async exists(): Promise<boolean> { return (await this.files.read("vault")) !== null; }

  async read(): Promise<JournalContent> {
    const { state = null, entries = [] } = parse<VaultFile>(await this.files.read("vault")) ?? {};
    return { state, entries: new Map(entries) };
  }

  async readSnapshot(): Promise<Map<string, string> | null> {
    const snapshot = parse<Array<[string, string]>>(await this.files.read("snapshot"));
    return snapshot && new Map(snapshot);
  }

  async write(change: JournalChange): Promise<void> {
    const { snapshot, entries, isWhole, state } = change;
    // A new snapshot before the vault that may need it, an old one after the vault that did.
    if (snapshot) await this.put("snapshot", [...snapshot]);
    const before = await this.read();
    if (entries || isWhole || state || (change.known && !before.state)) {
      const after = afterChange(before, change);
      await this.put("vault", { state: after.state, entries: [...after.entries] } satisfies VaultFile);
    }
    if (snapshot === null) await this.files.write("snapshot", null);
  }

  private async put(name: VaultFileName, content: unknown): Promise<void> {
    const text = JSON.stringify(content);
    await this.files.write(name, text);
    if ((await this.files.read(name)) !== text) throw new VaultWriteError();
  }

  async drop(): Promise<void> {
    await this.files.write("snapshot", null);
    await this.files.write("vault", null);
  }
}
