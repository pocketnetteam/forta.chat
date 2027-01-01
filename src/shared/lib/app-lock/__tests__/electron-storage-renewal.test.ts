/** With real folders: the same cases as StorageRenewalTest.kt, and what only the desktop app has.
 *  How the main process uses it: shared/lib/platform/electron-display-capture.test.ts. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface StorageRenewal {
  onStart(): void;
  request(): boolean;
  onPageState(hasPin: boolean, isLocked: boolean): boolean;
  eraseAtNextStart(): boolean;
}
const root = resolve(__dirname, "../../../../..");
const { createStorageRenewal } = createRequire(import.meta.url)(resolve(root, "electron/storage-renewal.cjs")) as {
  createStorageRenewal: (folder: string) => StorageRenewal;
};

let folder: string;
let renewal: StorageRenewal;
const NOTE = "storage-renewal.json";
const LIVE = "Local Storage/leveldb/000003.log";

const put = (name: string, text: string): void => {
  mkdirSync(dirname(join(folder, name)), { recursive: true });
  writeFileSync(join(folder, name), text);
};
const read = (name: string): string | null => existsSync(join(folder, name)) ? readFileSync(join(folder, name), "utf8") : null;
const allText = (at = folder): string => readdirSync(at)
  .map((name) => join(at, name))
  .map((path) => (statSync(path).isDirectory() ? allText(path) : readFileSync(path, "utf8")))
  .join();
/** The process that did the last thing is gone. */
const nextStart = (): void => {
  renewal = createStorageRenewal(folder);
  renewal.onStart();
};
const step = (): unknown => (read(NOTE) ? (JSON.parse(read(NOTE)!) as { step: string }).step : "NONE");

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  folder = mkdtempSync(join(tmpdir(), "forta-renewal-"));
  put(LIVE, "plain keys");
  put("Session Storage/000003.log", "twelve words");
  put("IndexedDB/app_chat_0.indexeddb.leveldb/000003.log", "messages");
  renewal = createStorageRenewal(folder);
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("new files for the localStorage of the desktop app", () => {
  it("the old ones go when a PIN has opened the vault from the new ones", () => {
    expect(renewal.request()).toBe(true);
    expect(read(LIVE)).toBe("plain keys");
    nextStart();
    expect(read(LIVE)).toBeNull();
    expect(allText()).not.toContain("twelve words");
    put(LIVE, "the vault");
    expect(renewal.onPageState(true, true)).toBe(false);
    expect(allText()).toContain("plain keys"); // not before the PIN
    expect(renewal.onPageState(true, false)).toBe(false);
    expect(allText()).toBe("messages,the vault");
    nextStart();
    expect([read(LIVE), read(NOTE)]).toEqual(["the vault", null]);
  });

  it("a start without a request, which is every one without a PIN, touches nothing", () => {
    const before = allText();
    nextStart();
    expect(renewal.onPageState(false, false)).toBe(false);
    expect(allText()).toBe(before);
    expect(readdirSync(folder)).toEqual(["IndexedDB", "Local Storage", "Session Storage"]);
  });

  it("a page that finds no vault gets the old files back, once", () => {
    renewal.request();
    nextStart();
    put(LIVE, "nothing but a theme");
    expect(renewal.onPageState(false, false)).toBe(true); // the app has to start again
    expect(allText()).toContain("plain keys");
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
    expect(renewal.onPageState(false, false)).toBe(false);
  });

  it("so does a page that never came up", () => {
    renewal.request();
    nextStart();
    nextStart();
    expect([read(LIVE), step()]).toEqual(["plain keys", "NONE"]);
  });

  it("a lock screen that was left without a PIN loses no ground", () => {
    renewal.request();
    nextStart();
    put(LIVE, "the vault");
    renewal.onPageState(true, true);
    for (let i = 0; i < 5; i++) nextStart();
    expect(read(LIVE)).toBe("the vault");
    renewal.onPageState(true, false);
    expect(allText()).not.toContain("plain keys");
  });

  it("a vault that is gone again before anybody could open it brings the old files back", () => {
    renewal.request();
    nextStart();
    renewal.onPageState(true, true);
    nextStart();
    expect(renewal.onPageState(false, false)).toBe(true);
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
  });

  it("turning the PIN off calls it off, and it is given up after three tries", () => {
    renewal.request();
    renewal.onPageState(false, false);
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
    for (let i = 0; i < 3; i++) {
      expect(renewal.request()).toBe(true);
      nextStart();
      nextStart();
    }
    expect(renewal.request()).toBe(false);
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
  });

  it("a kill between any two steps loses nothing", () => {
    put(NOTE, '{"step":"MOVED","tries":1}'); // killed before the files were moved
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
    renewal.request();
    nextStart();
    put(LIVE, "a page that never said anything");
    rmSync(join(folder, "Local Storage"), { recursive: true }); // killed while putting back
    nextStart();
    expect([read(LIVE), step()]).toEqual(["plain keys", "NONE"]);
  });
});

describe("a disk that does not do what it is told", () => {
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const failing = (name: "rmSync" | "renameSync" | "openSync", isHit: (path: string) => boolean): { mockRestore(): void } => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      if (isHit(String(args[0]))) throw Object.assign(new Error("no"), { code: "EBUSY" });
      return real(...args);
    }) as never);
  };

  it("moves nothing when it cannot be written down", () => {
    renewal.request();
    const full = failing("openSync", (path) => path.includes(NOTE));
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
    full.mockRestore();
    nextStart();
    expect(read(LIVE)).toBeNull();
  });

  it("goes on with the old files when they cannot be moved", () => {
    renewal.request();
    const busy = failing("renameSync", (path) => path.endsWith("Local Storage"));
    nextStart();
    expect([read(LIVE), step()]).toEqual(["plain keys", "NONE"]);
    busy.mockRestore();
    expect(renewal.request()).toBe(true);
  });

  it("does not start the app again and again when the old files cannot come back", () => {
    renewal.request();
    nextStart();
    const busy = failing("renameSync", (path) => path.endsWith("Local Storage.old"));
    nextStart();
    expect(renewal.onPageState(false, false)).toBe(false);
    expect([step(), allText()]).toEqual(["MOVED", expect.stringContaining("plain keys")]);
    busy.mockRestore();
    nextStart();
    expect(read(LIVE)).toBe("plain keys");
  });

  it("never brings old files back that could not be deleted: a PIN has opened the new ones", () => {
    renewal.request();
    nextStart();
    put(LIVE, "the vault");
    const busy = failing("rmSync", (path) => path.endsWith("Local Storage.old"));
    expect(renewal.onPageState(true, false)).toBe(false);
    expect(step()).toBe("OPENED");
    put(LIVE, "plain again, the PIN is off");
    expect(renewal.onPageState(false, false)).toBe(false);
    nextStart();
    expect(read(LIVE)).toBe("plain again, the PIN is off");
    busy.mockRestore();
    nextStart();
    expect([allText(), step()]).toEqual(["messages,plain again, the PIN is off", "NONE"]);
  });

  it("does not take leftovers of long ago for the files in use", () => {
    put("Local Storage.old/leveldb/000001.log", "of long ago");
    renewal.request();
    failing("rmSync", (path) => path.endsWith("Local Storage.old"));
    nextStart();
    expect([read(LIVE), step()]).toEqual(["plain keys", "NONE"]);
  });

  it("starts with a note that nobody can read", () => {
    for (const text of ["", "{", "null", '{"step":"constructor","tries":"x"}']) {
      put(NOTE, text);
      nextStart();
      expect([read(LIVE), renewal.onPageState(false, false)]).toEqual(["plain keys", false]);
    }
  });
});

describe("erasing the data of the desktop app", () => {
  it("happens at the next start, whatever the exchange was doing, and leaves the settings of the app itself", () => {
    renewal.request();
    nextStart();
    put(LIVE, "the vault");
    put("Network/Cookies", "a session"); // Windows
    put("Cookies", "a session");
    for (const name of ["vault.json", "vault.json.new", "vault-snapshot.json", "vault-snapshot.json.new"]) put(name, "the vault");
    put("desktop-settings.json", "tray");
    renewal.onPageState(true, true);
    expect(renewal.eraseAtNextStart()).toBe(true);
    expect(renewal.onPageState(false, false)).toBe(false);
    expect(allText()).not.toContain("plain keys");
    nextStart();
    expect(allText()).toBe("tray");
    put(LIVE, "a new account");
    nextStart();
    expect(read(LIVE)).toBe("a new account");
  });

  it("is left to the page when it cannot be written down, and nothing old comes back then", () => {
    const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    renewal.request();
    nextStart();
    vi.spyOn(fs, "openSync").mockImplementation(() => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
    expect(renewal.eraseAtNextStart()).toBe(false);
    vi.restoreAllMocks();
    expect(renewal.onPageState(false, false)).toBe(false);
    nextStart();
    expect(allText()).not.toContain("plain keys");
  });
});
