import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { savePrivateState } from "./playwright-private-state";

describe.skipIf(process.platform === "win32")("Playwright private state", () => {
  let root: string;
  let dir: string;
  let path: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "forta-state-"));
    dir = join(root, ".auth");
    path = join(dir, "user.json");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("replaces an old state atomically with owner-only permissions", async () => {
    await mkdir(dir);
    await writeFile(path, "{}");
    await chmod(dir, 0o755);
    await chmod(path, 0o644);
    const previous = await stat(path);
    await savePrivateState(path, { origins: [] });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const current = await stat(path);
    expect(current.mode & 0o777).toBe(0o600);
    expect(current.ino).not.toBe(previous.ino);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ origins: [] });
    expect(await readdir(dir)).toEqual(["user.json"]);
  });

  it("rejects a redirected state directory", async () => {
    await symlink(root, dir);
    await expect(savePrivateState(path, {})).rejects.toThrow();
    expect(await readdir(root)).toEqual([".auth"]);
  });
});
