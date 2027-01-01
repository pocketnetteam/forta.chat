/**
 * The journal in a browser: a database of its own.
 *
 * Nothing plain may ever get in here. What is deleted from a database of the
 * browser stays readable in its files for a long time.
 *
 * It is not as safe as a file (see docs/pin-lock.md): after a power cut or a full
 * disk the browser may lose what it has confirmed, or throw away all databases of
 * the page. Then localStorage has the copy that is left.
 */
import Dexie, { type Table } from "dexie";
import { VAULT_DB_NAME } from "@/shared/config";
import { withTimeout } from "@/shared/lib/with-timeout";
import { VaultWriteError, vaultState, type Journal, type JournalChange, type JournalContent, type VaultState } from "./vault-journal";

const DROP_TIMEOUT_MS = 3000;

class VaultDb extends Dexie {
  entries!: Table<{ key: string; value: string }, string>;
  about!: Table<{ key: "state"; state: VaultState } | { key: "snapshot"; entries: [string, string][] }, string>;

  constructor() {
    // "strict": resolved means on the disk, not on its way there.
    super(VAULT_DB_NAME, { chromeTransactionDurability: "strict" });
    this.version(1).stores({ entries: "key", about: "key" });
  }
}

export class DbJournal implements Journal {
  readonly keepsPlain = false;
  private opened: VaultDb | null = null;

  private get db(): VaultDb { return (this.opened ??= new VaultDb()); }

  async exists(): Promise<boolean> {
    // `Dexie.exists` makes the database and deletes it again when there is none.
    if (typeof indexedDB.databases !== "function") return Dexie.exists(VAULT_DB_NAME);
    return (await indexedDB.databases()).some(({ name }) => name === VAULT_DB_NAME);
  }

  async read(): Promise<JournalContent> {
    const { db } = this;
    const [entries, about] = await db.transaction("r", db.entries, db.about, () =>
      Promise.all([db.entries.toArray(), db.about.get("state")]));
    return {
      state: about?.key === "state" ? about.state : null,
      entries: new Map(entries.map(({ key, value }) => [key, value])),
    };
  }

  async readSnapshot(): Promise<Map<string, string> | null> {
    const row = await this.db.about.get("snapshot");
    return row?.key === "snapshot" ? new Map(row.entries) : null;
  }

  async write({ entries = new Map(), isWhole = false, state, snapshot, known }: JournalChange): Promise<void> {
    const { db } = this;
    const put = new Map([...entries].filter((entry): entry is [string, string] => entry[1] !== null));
    const remove = [...entries.keys()].filter((key) => !put.has(key));
    await db.transaction("rw", db.entries, db.about, async () => {
      const store = (all: ReadonlyMap<string, string>) =>
        db.entries.bulkPut([...all].map(([key, value]) => ({ key, value })));
      if (known && !(await db.about.get("state"))) {
        await store(known());
        await db.about.put({ key: "state", state: vaultState("on") });
      }
      if (isWhole) await db.entries.clear();
      await db.entries.bulkDelete(remove);
      await store(put);
      if (state) await db.about.put({ key: "state", state });
      if (snapshot) await db.about.put({ key: "snapshot", entries: [...snapshot] });
      if (snapshot === null) await db.about.delete("snapshot");
    });
    if (!(await this.holds(put, remove)) || (state && !(await this.hasState(state)))) throw new VaultWriteError();
  }

  private async holds(put: Map<string, string>, removed: string[]): Promise<boolean> {
    const found = await this.db.entries.bulkGet([...put.keys(), ...removed]);
    const values = [...put.values(), ...removed.map(() => undefined)];
    return values.every((value, i) => found[i]?.value === value);
  }

  private async hasState({ kind, mark }: VaultState): Promise<boolean> {
    const row = await this.db.about.get("state");
    return row?.key === "state" && row.state.kind === kind && row.state.mark === mark;
  }

  async drop(): Promise<void> {
    const { db } = this;
    this.opened = null;
    // Another tab can be asleep with the database open. It goes when that one wakes up.
    await withTimeout(Promise.resolve(db.delete()), DROP_TIMEOUT_MS, "Removing the vault database").catch(() => undefined);
  }
}
