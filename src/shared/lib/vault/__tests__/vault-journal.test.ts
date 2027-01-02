import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VAULT_DB_NAME } from "@/shared/config";
import { DbJournal } from "../db-journal";
import { FileJournal } from "../file-journal";
import type { VaultFiles } from "../vault-files";
import { VaultWriteError, vaultState, type Journal } from "../vault-journal";
import { TestJournal } from "./test-storage";

/** Files in memory. `log`: what was asked for. */
class TestFiles implements VaultFiles {
  readonly all = new Map<string, string>();
  readonly log: string[] = [];
  /** The writing of this one fails. */
  full = "";

  async read(name: string): Promise<string | null> { return this.all.get(name) ?? null; }
  async write(name: string, text: string | null): Promise<void> {
    this.log.push(`${text === null ? "delete" : "write"} ${name}`);
    if (name === this.full) throw new Error("ENOSPC");
    if (text === null) this.all.delete(name); else this.all.set(name, text);
  }
}

beforeEach(() => Dexie.delete(VAULT_DB_NAME));
afterEach(() => vi.restoreAllMocks());

// The tests of everything above run with the one in memory: it has to do the same.
describe.each<[string, () => Journal]>([
  ["the database", () => new DbJournal()],
  ["the files", () => new FileJournal(new TestFiles())],
  ["their double in the tests", () => new TestJournal()],
])("%s", (_name, make) => {
  let journal: Journal;
  beforeEach(() => { journal = make(); });

  it("is not there before the first change, and gone after it was dropped", async () => {
    expect(await journal.exists()).toBe(false);
    await journal.write({ entries: new Map([["a", "1"]]) });
    expect(await journal.exists()).toBe(true);
    await journal.drop();
    expect(await journal.exists()).toBe(false);
    expect(await journal.read()).toEqual({ state: null, entries: new Map() });
    expect(await journal.readSnapshot()).toBeNull();
  });

  it("keeps entries, the state and the snapshot apart, and changes only what it is told to", async () => {
    const state = vaultState("on", "m1");
    await journal.write({ entries: new Map([["a", "1"], ["b", "2"]]), state });
    await journal.write({ snapshot: new Map([["theme", "dark"]]) });
    await journal.write({ entries: new Map([["a", null], ["c", "3"], ["never there", null]]) });
    expect(await journal.read()).toEqual({ state, entries: new Map([["b", "2"], ["c", "3"]]) });
    expect(await journal.readSnapshot()).toEqual(new Map([["theme", "dark"]]));
    await journal.write({ snapshot: null });
    expect(await journal.readSnapshot()).toBeNull();
  });

  it("replaces all entries when they are the whole", async () => {
    await journal.write({ entries: new Map([["a", "1"], ["b", "2"]]), state: vaultState("on") });
    await journal.write({ entries: new Map([["b", "3"]]), isWhole: true });
    expect((await journal.read()).entries).toEqual(new Map([["b", "3"]]));
  });

  it("starts from the known vault when it turns out to be empty, and only then", async () => {
    const known = () => new Map([["vault", "whole"], ["data", "old"]]);
    await journal.write({ entries: new Map([["data", "new"]]), known });
    expect(await journal.read()).toMatchObject({
      state: { kind: "on", mark: "" }, entries: new Map([["vault", "whole"], ["data", "new"]]),
    });
    await journal.write({ entries: new Map([["data", null]]), known });
    expect((await journal.read()).entries).toEqual(new Map([["vault", "whole"]]));
    await journal.drop();
    await journal.write({ snapshot: new Map([["theme", "dark"]]), known });
    expect((await journal.read()).entries).toEqual(known());
  });
});

describe("the database", () => {
  const names = async (): Promise<Array<string | undefined>> => (await indexedDB.databases()).map(({ name }) => name);

  it("is not made by asking for it, whatever the browser can answer", async () => {
    const journal = new DbJournal();
    await journal.exists();
    expect(await names()).not.toContain(VAULT_DB_NAME);
    const databases = indexedDB.databases.bind(indexedDB);
    Object.assign(indexedDB, { databases: undefined });
    try {
      expect(await journal.exists()).toBe(false);
      await journal.write({ entries: new Map([["a", "1"]]) });
      expect(await journal.exists()).toBe(true);
    } finally {
      Object.assign(indexedDB, { databases });
    }
  });

  it("waits until a change is on the disk", async () => {
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
    await new DbJournal().write({ entries: new Map([["a", "1"]]) });
    const writes = transaction.mock.calls.filter(([, mode]) => mode === "readwrite");
    expect(writes.length).toBeGreaterThan(0);
    for (const [, , options] of writes) expect(options).toMatchObject({ durability: "strict" });
  });

  it("is read by the next page", async () => {
    await new DbJournal().write({ entries: new Map([["a", "1"]]), state: vaultState("off", "m") });
    expect(await new DbJournal().read()).toMatchObject({ state: { kind: "off", mark: "m" }, entries: new Map([["a", "1"]]) });
  });

  it("takes all of a change or nothing", async () => {
    const journal = new DbJournal();
    await journal.write({ entries: new Map([["a", "1"]]), state: vaultState("on") });
    // The last thing of the change cannot be stored.
    const snapshot = new Map([["x", (() => undefined) as unknown as string]]);
    await expect(journal.write({ entries: new Map([["a", "2"], ["b", "2"]]), snapshot })).rejects.toThrow();
    expect((await journal.read()).entries).toEqual(new Map([["a", "1"]]));
  });

  it("says so when it does not hold what was written", async () => {
    const journal = new DbJournal();
    await journal.write({ entries: new Map([["a", "1"]]) });
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore) {
      return this.get("a") as IDBRequest<IDBValidKey>; // answers, and does nothing
    });
    await expect(journal.write({ entries: new Map([["a", "2"]]) })).rejects.toThrow(VaultWriteError);
    await expect(journal.write({ state: vaultState("off", "m") })).rejects.toThrow(VaultWriteError);
  });

  it("does not wait for ever for another tab that keeps it open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const journal = new DbJournal();
    vi.spyOn(Dexie.prototype, "delete").mockReturnValue(new Dexie.Promise(() => undefined) as never);
    const dropped = journal.drop();
    await vi.advanceTimersByTimeAsync(3000);
    await dropped;
    vi.useRealTimers();
  });
});

describe("the files", () => {
  let files: TestFiles;
  let journal: FileJournal;
  const snapshot = new Map([["theme", "dark"]]);
  const PLAIN = [["forta-chat:sessions", "[1]"]] as const;
  beforeEach(async () => {
    files = new TestFiles();
    journal = new FileJournal(files);
    await journal.write({ entries: new Map([["a", "1"]]), state: vaultState("on", "m"), snapshot });
    files.log.length = 0;
  });

  it("hold the plain copies for as long as the state says so", async () => {
    await journal.write({ isWhole: true, state: { ...vaultState("off", "n"), plain: PLAIN } });
    expect(await new FileJournal(files).read()).toMatchObject({ state: { kind: "off", mark: "n", plain: PLAIN }, entries: new Map() });
    await journal.write({ entries: new Map([["a", "2"]]), state: vaultState("on", "o") });
    expect([...files.all.values()].join()).not.toContain("sessions");
  });

  it("never leave the vault without a snapshot it may need", async () => {
    await journal.write({ entries: new Map([["a", "2"]]), snapshot });
    await journal.write({ entries: new Map([["a", "3"]]), snapshot: null });
    await journal.drop();
    expect(files.log).toEqual(["write snapshot", "write vault", "write vault", "delete snapshot", "delete snapshot", "delete vault"]);
  });

  it("are not written without need: the snapshot is big, and the vault changes often", async () => {
    await journal.write({ entries: new Map([["a", "2"]]) });
    await journal.write({ snapshot, known: () => new Map() });
    expect(files.log).toEqual(["write vault", "write snapshot"]);
  });

  it("stay as they were when one of them cannot be written", async () => {
    for (const name of ["snapshot", "vault"]) {
      files.full = name;
      await expect(journal.write({ entries: new Map([["a", "2"]]), snapshot })).rejects.toThrow("ENOSPC");
      expect((await journal.read()).entries).toEqual(new Map([["a", "1"]]));
    }
  });

  it("are read back: what does not come back as it was has not been written", async () => {
    vi.spyOn(files, "write").mockResolvedValue();
    await expect(journal.write({ entries: new Map([["a", "2"]]) })).rejects.toThrow(VaultWriteError);
  });

  it("count as empty when they cannot be understood", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    files.all.set("vault", '{"state":{"kind":"on"').set("snapshot", "[[");
    expect(await journal.exists()).toBe(true);
    expect(await journal.read()).toEqual({ state: null, entries: new Map() });
    expect(await journal.readSnapshot()).toBeNull();
  });
});
