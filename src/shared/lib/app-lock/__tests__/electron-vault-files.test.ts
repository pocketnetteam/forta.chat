/** With real files: the same cases as VaultFilesTest.kt, and what only the desktop app has.
 *  How the main process uses it: shared/lib/platform/electron-display-capture.test.ts. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultFiles } from "@/shared/lib/vault/vault-files";

const require = createRequire(import.meta.url);
const { createVaultFiles } = require(resolve(__dirname, "../../../../../electron/vault-files.cjs")) as {
  createVaultFiles: (folder: string) => VaultFiles;
};
/** The module that has just been loaded holds the same object. */
const fs = require("fs/promises") as typeof import("node:fs/promises");

let folder: string;
let files: VaultFiles;
const at = (name: string): string => join(folder, name);
const busy = Object.assign(new Error(`EBUSY: resource busy or locked, rename '/home/somebody'`), { code: "EBUSY" });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "forta-vault-"));
  files = createVaultFiles(folder);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

describe("the files of the vault in the desktop app", () => {
  it("are replaced as a whole, for nobody else to read", async () => {
    expect(await files.read("vault")).toBeNull();
    await files.write("vault", "one");
    await files.write("snapshot", "settings");
    await files.write("vault", "two ключ");
    expect([await files.read("vault"), await files.read("snapshot")]).toEqual(["two ключ", "settings"]);
    expect(statSync(at("vault.json")).mode & 0o777).toBe(0o600);
    await files.write("snapshot", null);
    await files.write("snapshot", null);
    expect(readdirSync(folder)).toEqual(["vault.json"]);
  });

  it("a kill in the middle leaves the old one and nothing of the new one", async () => {
    await files.write("vault", "the vault");
    writeFileSync(at("vault.json.new"), "plain ke");
    expect(await createVaultFiles(folder).read("vault")).toBe("the vault");
    expect(readdirSync(folder)).toEqual(["vault.json"]);
  });

  it("the text is on the disk before it replaces the old one", async () => {
    await files.write("vault", "old");
    const order: string[] = [];
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { order.push(args[0] === folder ? "folder" : `${readFileSync(args[0] as string, "utf8")}, then ${readFileSync(at("vault.json"), "utf8")}`); return sync(); };
      return handle;
    });
    await files.write("vault", "new");
    expect(order).toEqual(["new, then old", "folder"]);
  });

  it("what cannot be written leaves the old one, and says why without saying where", async () => {
    await files.write("vault", "old");
    vi.spyOn(fs, "rename").mockRejectedValue(Object.assign(new Error(`ENOSPC, '${folder}'`), { code: "ENOSPC" }));
    await expect(files.write("vault", "new")).rejects.toThrow(/^The vault file: ENOSPC$/);
    expect(readdirSync(folder)).toEqual(["vault.json"]);
    expect(await files.read("vault")).toBe("old");
  });

  it("waits while another program is reading the file, as Windows has it, but not for ever", async () => {
    await files.write("vault", "old");
    const rename = fs.rename;
    let tries = 0;
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (++tries <= 3) throw busy;
      await rename(from, to);
    });
    await files.write("vault", "new");
    expect([await files.read("vault"), tries]).toEqual(["new", 4]);
    spy.mockRejectedValue(busy);
    await expect(files.write("vault", "newer")).rejects.toThrow(/^The vault file: EBUSY$/);
    expect(await files.read("vault")).toBe("new");
  });

  it("whatever is there but cannot be read is not taken for nothing", async () => {
    mkdirSync(at("vault.json"));
    await expect(files.read("vault")).rejects.toThrow("The vault file: E");
    await expect(files.write("vault", null)).rejects.toThrow("The vault file: E");
  });

  it("there are no others, and only text goes into them", async () => {
    writeFileSync(at("Cookies"), "x");
    for (const name of ["../x", "Cookies", "constructor", ""]) {
      await expect(files.read(name as "vault")).rejects.toThrow("no such file");
      await expect(files.write(name as "vault", null)).rejects.toThrow("no such file");
    }
    await expect(files.write("vault", undefined as unknown as string)).rejects.toThrow("no text");
    expect([existsSync(at("Cookies")), existsSync(at("vault.json"))]).toEqual([true, false]);
  });

  it("one after the other: the last one counts", async () => {
    const writes = ["1", "2", "3"].map((text) => files.write("vault", text));
    const read = files.read("vault");
    await Promise.all(writes);
    expect(await read).toBe("3");
  });
});
