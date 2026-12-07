import { describe, it, expect, beforeAll, afterAll } from "vitest";
import "fake-indexeddb/auto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ChatDatabase } from "../schema";

// Guard: Dexie's `where("x")` / `orderBy("x")` throws SchemaError at run time
// when `x` is not an index of the table. Callers often swallow that error
// (boot recovery did, so stuck uploads were never recovered), and tests with
// a hand-written schema hide it. This reads every repository source and
// checks each literal index name against the real ChatDatabase schema.

const LOCAL_DB_DIR = join(__dirname, "..");

interface IndexUse {
  file: string;
  table: string;
  index: string;
}

function collectIndexUses(): IndexUse[] {
  const uses: IndexUse[] = [];
  const files = readdirSync(LOCAL_DB_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );
  // `<x>.messages\n  .where("[roomId+timestamp]")` and `.orderBy("…")`
  const re = /\.(\w+)\s*\.(?:where|orderBy)\(\s*"([^"]+)"/g;
  for (const file of files) {
    const src = readFileSync(join(LOCAL_DB_DIR, file), "utf8");
    for (const m of src.matchAll(re)) {
      uses.push({ file, table: m[1], index: m[2] });
    }
  }
  return uses;
}

let db: ChatDatabase;

beforeAll(async () => {
  db = new ChatDatabase(`test-query-indexes-${Date.now()}`);
  await db.open();
});

afterAll(async () => {
  await db.delete();
});

describe("local-db queries use only declared indexes", () => {
  it("finds the queries it guards", () => {
    // Sanity: the scan must see real call sites, or the guard is vacuous.
    const uses = collectIndexUses();
    expect(uses.some((u) => u.table === "messages" && u.index === "[roomId+status]")).toBe(true);
    expect(uses.length).toBeGreaterThan(20);
  });

  it("every where()/orderBy() names an index of its table", () => {
    const tableNames = new Set(db.tables.map((t) => t.name));
    const missing: string[] = [];
    for (const use of collectIndexUses()) {
      // `this.db.foo.where` — only property accesses that are real tables
      if (!tableNames.has(use.table)) continue;
      const schema = db.table(use.table).schema;
      const isPrimary = schema.primKey.name === use.index;
      const isIndex = schema.indexes.some((i) => i.name === use.index);
      // Dexie 4 serves the leading field of a compound index as a virtual
      // index: `[chatId+createdAt]` answers `where("chatId")`. Only the leading
      // field — `[roomId+status]` does NOT answer `where("status")`.
      const isVirtual = schema.indexes.some(
        (i) => i.compound && Array.isArray(i.keyPath) && i.keyPath[0] === use.index,
      );
      if (!isPrimary && !isIndex && !isVirtual) missing.push(`${use.file}: ${use.table}.${use.index}`);
    }
    expect(missing).toEqual([]);
  });

  it("a non-leading compound field is not an index (the bug this guards)", async () => {
    await expect(
      db.messages.where("status").equals("pending").count(),
    ).rejects.toThrow(/not indexed/);
  });
});
