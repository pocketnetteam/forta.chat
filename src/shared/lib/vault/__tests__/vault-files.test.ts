// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElectronApiMock } from "@/shared/lib/platform/create-electron-api-mock";
import { PortFiles, systemFiles, type VaultPort } from "../vault-files";

/** What Android answers: VaultPortTest checks the same words on the other side. */
class TestPort implements VaultPort {
  onmessage: ((event: { data: string }) => void) | null = null;
  readonly asked: string[] = [];
  postMessage(message: string): void { this.asked.push(message); }
  answer(text: string): void { this.onmessage?.({ data: text }); }
}

afterEach(() => {
  delete window.fortaVault;
  delete window.electronAPI;
});

describe("the files of the vault on Android", () => {
  it("are asked for by number, and get their own answer in whatever order it comes", async () => {
    const port = new TestPort();
    const files = new PortFiles(port);
    const answers = [
      files.read("vault"), files.write("snapshot", "first\nsecond"), files.write("snapshot", null), files.read("snapshot"),
    ];
    expect(port.asked).toEqual(["1 read vault\n", "2 write snapshot\nfirst\nsecond", "3 delete snapshot\n", "4 read snapshot\n"]);
    for (const answer of ["4 none\n", "3 ok\n", "2 ok\n", '1 ok\n{"a":\n"ключ"}']) port.answer(answer);
    expect(await Promise.all(answers)).toEqual(['{"a":\n"ключ"}', undefined, undefined, null]);
  });

  it("a failure is one, and never an empty file", async () => {
    const port = new TestPort();
    const files = new PortFiles(port);
    const answers = [files.read("vault"), files.write("vault", "text")];
    port.answer("1 failed\nFileNotFoundException");
    port.answer("2 failed\nIOException");
    for (const answer of answers) await expect(answer).rejects.toThrow("A file of the vault: ");
    port.answer("7 ok\nof a page before this one"); // nobody waits for it
  });
});

describe("where the files of the vault are", () => {
  it("what the system offers is used, and a browser has none", async () => {
    expect(systemFiles()).toBeNull();
    window.electronAPI = createElectronApiMock({});
    expect(systemFiles()).toBeNull(); // the page can be newer than the app around it

    const readVaultFile = vi.fn(async () => "text");
    const writeVaultFile = vi.fn(async () => undefined);
    window.electronAPI = createElectronApiMock({ readVaultFile, writeVaultFile });
    const files = systemFiles()!;
    expect(await files.read("vault")).toBe("text");
    await files.write("snapshot", null);
    expect([readVaultFile.mock.calls, writeVaultFile.mock.calls]).toEqual([[["vault"]], [["snapshot", null]]]);

    window.fortaVault = new TestPort();
    expect(systemFiles()).toBeInstanceOf(PortFiles);
  });
});
