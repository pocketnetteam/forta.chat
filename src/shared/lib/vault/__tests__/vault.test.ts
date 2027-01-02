import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noDeviceKey, type DeviceKey } from "../device-key";
import { createVault, dissolveVault } from "../migration";
import { Vault } from "../vault";
import { VaultChangedError } from "../vault-disk";
import { parseVaultFile } from "../vault-format";
import { VAULT_DATA_PREFIX, VAULT_KEY } from "../vault-keys";
import { MAIN_PIN, SEPARATE_PIN, TEST_ITERATIONS, TestDeviceKey, TestStorage, stubLocks, testAccount } from "./test-storage";

const A = testAccount(1);
const B = testAccount(2);
const C = testAccount(3);

const sessions = (...accounts: Array<{ address: string }>): [string, string] => [
  "forta-chat:sessions", JSON.stringify(accounts.map((a, i) => ({ ...a, addedAt: i + 1 }))),
];

let storage: TestStorage;
let vault: Vault;

/** The app started anew with what is on the disk. */
const restart = (): Vault => new Vault(storage.disk, () => noDeviceKey);

async function restartWith(pin: string): Promise<Vault> {
  const next = restart();
  expect((await next.unlock(pin)).ok).toBe(true);
  return next;
}

const addresses = (v: Vault): string[] => v.accounts().map((a) => a.address);

beforeEach(async () => {
  stubLocks();
  storage = new TestStorage([sessions(A, B, C), ["forta-chat:activeAccount", JSON.stringify(A.address)]]);
  vault = await createVault(
    { pin: MAIN_PIN, disk: storage.disk, devices: [noDeviceKey], iterations: TEST_ITERATIONS },
    () => undefined,
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("the main PIN", () => {
  it("opens every account; any other PIN opens nothing", async () => {
    const next = restart();
    expect(next.state).toBe("locked");
    expect(next.accounts()).toEqual([]);
    expect(await next.unlock("000001")).toEqual({ ok: false, reason: "wrong-pin" });
    expect(next.state).toBe("locked");
    expect(await next.unlock(MAIN_PIN)).toEqual({ ok: true, scope: "main" });
    expect(addresses(next)).toEqual([A.address, B.address, C.address]);
    expect(next.hasSeparatePin).toBe(false);
  });

  it("is the same PIN however the keyboard composes its letters", async () => {
    expect(await vault.changePin(MAIN_PIN, "caf\u00e9-77")).toBe("done");
    expect((await restart().unlock("cafe\u0301-77")).ok).toBe(true);
  });

  it("can be changed only with the current one, and the old one stops working", async () => {
    expect(await vault.changePin("999999", "161803")).toBe("wrong-pin");
    expect(await vault.changePin(MAIN_PIN, "161803")).toBe("done");
    expect(await restart().unlock(MAIN_PIN)).toEqual({ ok: false, reason: "wrong-pin" });
    expect(addresses(await restartWith("161803"))).toHaveLength(3);
    // The page that changed it goes on working.
    vault.setActive(B.address);
    await vault.flush();
    expect((await restartWith("161803")).active()).toBe(B.address);
  });

  it("tells a damaged or missing vault from a wrong PIN", async () => {
    const file = JSON.parse(storage.getItem(VAULT_KEY)!);
    const write = (raw: string | null) => storage.disk.commit(new Map([[VAULT_KEY, raw]]));
    await write("{");
    expect(await restart().unlock(MAIN_PIN)).toEqual({ ok: false, reason: "damaged" });
    await write(JSON.stringify({ ...file, rings: [file.rings[1], file.rings[0]] }));
    expect(await restart().unlock(MAIN_PIN)).toEqual({ ok: false, reason: "damaged" });
    await write(null);
    expect(await restart().unlock(MAIN_PIN)).toEqual({ ok: false, reason: "gone" });
  });

  it("opens the account even when its record of drafts and tokens is damaged", async () => {
    vault.set(A.address, "draft", "x");
    await vault.flush();
    await storage.disk.commit(new Map(storage.disk.keys(VAULT_DATA_PREFIX).map((key) => [key, "AAAA"])));
    const next = await restartWith(MAIN_PIN);
    expect(next.accounts().map((a) => a.privateKey)).toEqual([A.privateKey, B.privateKey, C.privateKey]);
    expect(next.get(A.address, "draft")).toBeNull();
  });
});

describe("the separate PIN", () => {
  beforeEach(async () => {
    expect(await vault.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN)).toBe("done");
  });

  it("opens its account and shows no sign of the others", async () => {
    const next = await restartWith(SEPARATE_PIN);
    expect(next.scope).toBe("account");
    expect(next.accounts()).toEqual([{ ...B, addedAt: 2, separate: false }]);
    expect(next.active()).toBe(B.address);
    expect(next.hasSeparatePin).toBe(false);
    expect(next.get(A.address, "draft")).toBeNull();
    expect(next.set(A.address, "draft", "x")).toBe(false);
    next.setActive(A.address);
    expect(next.active()).toBe(B.address);
    // Not in what it keeps in memory either.
    expect(JSON.stringify([...(next as unknown as { extra: Map<string, string> }).extra])).not.toContain("separate-pin");
  });

  it("leaves everything to the main PIN", async () => {
    const next = await restartWith(MAIN_PIN);
    expect(next.accounts().map((a) => [a.address, a.separate])).toEqual([
      [A.address, false], [B.address, true], [C.address, false],
    ]);
    expect(next.hasSeparatePin).toBe(true);
    expect(next.active()).toBe(A.address);
  });

  it("must differ from the main PIN, in both directions", async () => {
    expect(await vault.setSeparatePin(MAIN_PIN, B.address, MAIN_PIN)).toBe("pin-taken");
    expect(await vault.changePin(MAIN_PIN, SEPARATE_PIN)).toBe("pin-taken");
    const separate = await restartWith(SEPARATE_PIN);
    expect(await separate.changePin(SEPARATE_PIN, MAIN_PIN)).toBe("pin-taken");
    // Nothing was changed by the refusals.
    expect((await restartWith(MAIN_PIN)).scope).toBe("main");
    expect((await restartWith(SEPARATE_PIN)).scope).toBe("account");
  });

  it("does not recognize the main PIN when it asks for the current one", async () => {
    const separate = await restartWith(SEPARATE_PIN);
    expect(await separate.checkPin(MAIN_PIN)).toBe(false);
    expect(await separate.changePin(MAIN_PIN, "161803")).toBe("wrong-pin");
    expect(await separate.checkPin(SEPARATE_PIN)).toBe(true);
    // Nor does the main scope take the separate one for its own.
    expect(await vault.checkPin(SEPARATE_PIN)).toBe(false);
    expect(await vault.setSeparatePin(SEPARATE_PIN, A.address, "161803")).toBe("wrong-pin");
  });

  it("cannot be given or removed by its own holder", async () => {
    const separate = await restartWith(SEPARATE_PIN);
    expect(await separate.setSeparatePin(SEPARATE_PIN, B.address, "161803")).toBe("wrong-pin");
    expect(await separate.removeSeparatePin(SEPARATE_PIN)).toBe("wrong-pin");
  });

  it("can be changed by its holder; the main PIN still opens everything", async () => {
    const separate = await restartWith(SEPARATE_PIN);
    expect(await separate.changePin(SEPARATE_PIN, "161803")).toBe("done");
    expect((await restart().unlock(SEPARATE_PIN)).ok).toBe(false);
    expect(addresses(await restartWith("161803"))).toEqual([B.address]);
    expect(addresses(await restartWith(MAIN_PIN))).toHaveLength(3);
  });

  it("moves to another account", async () => {
    expect(await vault.setSeparatePin(MAIN_PIN, C.address, "161803")).toBe("done");
    expect((await restart().unlock(SEPARATE_PIN)).ok).toBe(false);
    expect(addresses(await restartWith("161803"))).toEqual([C.address]);
    expect((await restartWith(MAIN_PIN)).accounts().map((a) => a.separate)).toEqual([false, false, true]);
  });

  it("is removed without a trace, and what it opened belongs to the main PIN again", async () => {
    const separate = await restartWith(SEPARATE_PIN);
    separate.addAccount("PNewxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "4".repeat(64), 9);
    await separate.flush();
    const next = await restartWith(MAIN_PIN);
    expect(await next.removeSeparatePin(MAIN_PIN)).toBe("done");
    expect(await restart().unlock(SEPARATE_PIN)).toEqual({ ok: false, reason: "wrong-pin" });
    const after = await restartWith(MAIN_PIN);
    expect(after.accounts()).toHaveLength(4);
    expect(after.accounts().some((a) => a.separate)).toBe(false);
    expect(after.hasSeparatePin).toBe(false);
  });

  it("does not open what is written after it was removed", async () => {
    const oldRing = parseVaultFile(storage.getItem(VAULT_KEY))!;
    await vault.removeSeparatePin(MAIN_PIN);
    const now = parseVaultFile(storage.getItem(VAULT_KEY))!;
    // An old slot put into the new file: its key no longer fits the ring.
    await storage.disk.commit(new Map([[VAULT_KEY, JSON.stringify({ ...now, slots: oldRing.slots })]]));
    expect(await restart().unlock(SEPARATE_PIN)).toEqual({ ok: false, reason: "damaged" });
  });

  it("hides an account again only by its key, and the main PIN then sees it once", async () => {
    vault.set(A.address, "hidden", "main list");
    await vault.flush();
    const separate = await restartWith(SEPARATE_PIN);
    // Adding an account that only the main PIN knows behaves like any new one.
    separate.addAccount(A.address, A.privateKey, 50);
    separate.set(A.address, "draft", "typed here");
    await separate.flush();
    expect(separate.get(A.address, "hidden")).toBeNull();

    const main = await restartWith(MAIN_PIN);
    await main.flush();
    expect(addresses(main).filter((a) => a === A.address)).toHaveLength(1);
    expect(main.get(A.address, "draft")).toBe("typed here");
    expect(main.get(A.address, "hidden")).toBe("main list");
    const again = await restartWith(MAIN_PIN);
    expect(addresses(again)).toHaveLength(3);
    expect(again.get(A.address, "hidden")).toBe("main list");
    expect([...storage.map.keys()].filter((k) => k.startsWith(VAULT_DATA_PREFIX))).toHaveLength(3);
  });
});

describe("the file", () => {
  const shape = (raw: string) => {
    const file = parseVaultFile(raw)!;
    return { slots: file.slots.map((s) => s.length), rings: file.rings.map((r) => r.length), pin: file.pin, keys: Object.keys(JSON.parse(raw)) };
  };

  it("has the same shape with and without a separate PIN", async () => {
    const without = shape(storage.getItem(VAULT_KEY)!);
    await vault.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    expect(shape(storage.getItem(VAULT_KEY)!)).toEqual(without);
    await vault.removeSeparatePin(MAIN_PIN);
    expect(shape(storage.getItem(VAULT_KEY)!)).toEqual(without);
  });

  it("offers the six-digit pad only while every PIN has six digits", async () => {
    const input = () => parseVaultFile(storage.getItem(VAULT_KEY))!.pin;
    expect(input()).toBe("digits6");
    await vault.setSeparatePin(MAIN_PIN, B.address, "a longer one");
    expect(input()).toBe("any");
    const separate = await restartWith("a longer one");
    await separate.changePin("a longer one", SEPARATE_PIN);
    // Its holder cannot know the other PIN, so the pad stays until that one is typed.
    expect(input()).toBe("any");
    const main = await restartWith(MAIN_PIN);
    await main.flush();
    expect(input()).toBe("digits6");
    await main.changePin(MAIN_PIN, "two words 7");
    expect(input()).toBe("any");
  });
});

describe("a running app", () => {
  it("saves values, removals, the open account and removed accounts", async () => {
    vault.set(A.address, "draft", "hello");
    vault.set(B.address, "draft", "gone soon");
    vault.set(B.address, "draft", null);
    vault.set(null, "auto-lock", "5");
    vault.setActive(B.address);
    vault.removeAccount(C.address);
    await vault.flush();
    const next = await restartWith(MAIN_PIN);
    expect(next.get(A.address, "draft")).toBe("hello");
    expect(next.keys(A.address, "dr")).toEqual(["draft"]);
    expect(next.get(B.address, "draft")).toBeNull();
    expect(next.get(null, "auto-lock")).toBe("5");
    expect(next.active()).toBe(B.address);
    expect(addresses(next)).toEqual([A.address, B.address]);
    expect([...storage.map.keys()].filter((k) => k.startsWith(VAULT_DATA_PREFIX))).toHaveLength(2);
  });

  it("opens another account when the open one is removed, and none when none is left", async () => {
    vault.removeAccount(A.address);
    expect(vault.active()).toBe(B.address);
    vault.removeAccount(B.address);
    vault.removeAccount(C.address);
    expect(vault.active()).toBeNull();
    await vault.flush();
    const next = await restartWith(MAIN_PIN);
    expect(next.accounts()).toEqual([]);
    next.addAccount(A.address, A.privateKey, 1);
    expect(next.active()).toBe(A.address);
    await next.flush();
    expect((await restartWith(MAIN_PIN)).accounts()[0].privateKey).toBe(A.privateKey);
  });

  it("forgets the private keys while it is locked, but goes on saving", async () => {
    vault.veil();
    expect(vault.state).toBe("veiled");
    expect(addresses(vault)).toHaveLength(3);
    expect(vault.accounts().every((a) => a.privateKey === "")).toBe(true);
    const memory = JSON.stringify(vault, (key, v: unknown) => {
      if (key === "storage") return null;
      return v instanceof Map ? [...v] : v;
    });
    for (const { privateKey } of [A, B, C]) expect(memory).not.toContain(privateKey);

    vault.set(A.address, "session", "new sync token");
    vault.set(null, "phase", "confirming");
    await vault.flush();
    expect((await restartWith(MAIN_PIN)).get(A.address, "session")).toBe("new sync token");

    expect(await vault.unlock("000001")).toEqual({ ok: false, reason: "wrong-pin" });
    expect(vault.state).toBe("veiled");
    expect(await vault.unlock(MAIN_PIN)).toEqual({ ok: true, scope: "main" });
    expect(vault.accounts().map((a) => a.privateKey)).toEqual([A.privateKey, B.privateKey, C.privateKey]);
    expect(vault.get(A.address, "session")).toBe("new sync token");
    await vault.flush();
    expect((await restartWith(MAIN_PIN)).get(null, "phase")).toBe("confirming");
  });

  it("keeps an account that was added a moment before the lock", async () => {
    const D = testAccount(4);
    vault.addAccount(D.address, D.privateKey, 10);
    vault.veil();
    await vault.flush();
    expect(vault.accounts().every((a) => a.privateKey === "")).toBe(true);
    expect((await restartWith(MAIN_PIN)).accounts().at(-1)?.privateKey).toBe(D.privateKey);
  });

  it("hands out a ticket, and changes nothing, when the PIN of the other scope is typed", async () => {
    await vault.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    vault.veil();
    const result = await vault.unlock(SEPARATE_PIN);
    expect(result).toEqual({ ok: true, scope: "account", ticket: expect.any(String) });
    expect(vault.state).toBe("veiled");
    expect(vault.scope).toBe("main");
    const clean = restart();
    expect(await clean.adopt((result as { ticket: string }).ticket)).toEqual({ ok: true, scope: "account" });
    expect(addresses(clean)).toEqual([B.address]);
    expect(await restart().adopt("nonsense")).toEqual({ ok: false, reason: "damaged" });
  });

  it("knows nothing any more after a full lock, and writes nothing more", async () => {
    await vault.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { writes } = storage;
    vault.set(A.address, "draft", "x");
    vault.lock();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    expect(storage.writes).toBe(writes);
    expect([vault.state, vault.scope, vault.active(), vault.accounts()]).toEqual(["locked", null, null, []]);
    expect(vault.set(A.address, "draft", "x")).toBe(false);
  });

  it("merges what two tabs save, and takes over the other tab's changes", async () => {
    const other = await restartWith(MAIN_PIN);
    vault.set(A.address, "draft-1", "from this tab");
    other.set(A.address, "draft-2", "from the other");
    await vault.flush();
    await other.flush();
    vault.set(A.address, "draft-3", "not saved yet");
    await vault.refresh();
    expect(vault.keys(A.address, "draft").sort()).toEqual(["draft-1", "draft-2", "draft-3"]);

    // An account added in one tab survives the housekeeping of the other.
    const D = testAccount(4);
    other.addAccount(D.address, D.privateKey, 10);
    await other.flush();
    await vault.unlock(MAIN_PIN);
    await vault.flush();
    expect((await restartWith(MAIN_PIN)).accounts().at(-1)?.privateKey).toBe(D.privateKey);
  });

  it("has the accounts the other tab has added, but shows the one it was showing", async () => {
    const other = await restartWith(MAIN_PIN);
    const D = testAccount(4);
    other.addAccount(D.address, D.privateKey, 10);
    other.removeAccount(C.address);
    other.setActive(B.address);
    await other.flush();
    expect(vault.active()).toBe(A.address);
    await vault.refresh();
    expect(vault.accounts().map((a) => a.privateKey)).toEqual([A.privateKey, B.privateKey, D.privateKey]);
    expect(vault.active()).toBe(A.address);
    vault.veil();
    await vault.unlock(MAIN_PIN);
    expect(vault.active()).toBe(A.address);

    // Under the lock no private key comes back with them.
    const E = testAccount(5);
    other.addAccount(E.address, E.privateKey, 11);
    await other.flush();
    const refreshed = vault.refresh();
    vault.veil();
    await refreshed;
    expect(vault.accounts().map((a) => a.privateKey).join("")).toBe("");
    await vault.refresh();
    expect(vault.accounts().map((a) => a.privateKey).join("")).toBe("");
    await vault.unlock(MAIN_PIN);
    expect(vault.accounts().at(-1)?.privateKey).toBe(E.privateKey);

    // The one on the screen here was signed out there.
    other.removeAccount(A.address);
    await other.flush();
    await vault.refresh();
    expect([addresses(vault).includes(A.address), vault.active()]).toEqual([false, B.address]);
  });

  it("does not show an account again that was signed out here while the disk was full", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    storage.fullFrom = storage.writes + 1;
    vault.removeAccount(B.address);
    await expect(vault.flush()).rejects.toThrow("full");
    await vault.refresh();
    vault.veil();
    await vault.unlock(MAIN_PIN);
    expect(addresses(vault)).toEqual([A.address, C.address]);
    // Signed in again before that: this one stays.
    vault.addAccount(B.address, B.privateKey, 20);
    await vault.refresh();
    storage.fullFrom = Infinity;
    await vault.flush();
    await vault.refresh();
    for (const each of [vault, await restartWith(MAIN_PIN)]) {
      expect(each.accounts().map((a) => a.privateKey)).toEqual([A.privateKey, C.privateKey, B.privateKey]);
    }
    vi.restoreAllMocks();
  });

  it("builds on what another tab wrote a moment ago, also before localStorage shows it here", async () => {
    const late = storage.otherTab();
    const other = new Vault(late.disk, () => noDeviceKey);
    await other.unlock(MAIN_PIN);
    await other.flush();
    const D = testAccount(4);
    vault.addAccount(D.address, D.privateKey, 10);
    vault.set(A.address, "draft", "from the first tab");
    await vault.flush();
    expect(late.getItem(VAULT_KEY)).not.toBe(storage.getItem(VAULT_KEY));

    other.setActive(B.address);
    other.set(A.address, "token", "from the second");
    await other.flush();
    for (const { disk } of [late, await late.nextStart()]) {
      const next = new Vault(disk, () => noDeviceKey);
      await next.unlock(MAIN_PIN);
      expect([next.accounts().at(-1)?.privateKey, next.active()]).toEqual([D.privateKey, B.address]);
      expect([next.get(A.address, "draft"), next.get(A.address, "token")]).toEqual(["from the first tab", "from the second"]);
    }
  });

  it("does not bring the vault back after another tab has turned the PIN off", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const late = storage.otherTab();
    const other = new Vault(late.disk, () => noDeviceKey);
    await other.unlock(MAIN_PIN);
    await other.flush();
    const failed = vi.fn();
    other.onSaveFailed = failed;
    await dissolveVault(vault, storage.disk, () => undefined);
    const written = storage.journal.content;

    const D = testAccount(4);
    other.addAccount(D.address, D.privateKey, 10);
    // Whoever adds it is told, and there is nothing about a full disk: the page starts anew.
    await expect(other.flush()).rejects.toThrow(VaultChangedError);
    expect(failed).not.toHaveBeenCalled();
    expect(storage.journal.content).toBe(written);
    expect(storage.getItem(VAULT_KEY)).toBeNull();
    vi.restoreAllMocks();
  });

  it("is not opened any more by a page that has not heard that another tab turned the PIN off", async () => {
    const slow = storage.otherTab();
    await dissolveVault(vault, storage.disk, () => undefined);
    await expect(new Vault(slow.disk, () => noDeviceKey).unlock(MAIN_PIN)).rejects.toThrow(VaultChangedError);
  });

  it("opens and reads without the database, but does not say that anything was saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(storage.journal, "read").mockRejectedValue(new DOMException("no", "UnknownError"));
    vi.spyOn(storage.journal, "write").mockRejectedValue(new DOMException("no", "UnknownError"));
    const next = await restartWith(MAIN_PIN);
    expect(next.accounts()[0].privateKey).toBe(A.privateKey);
    next.set(A.address, "draft", "x");
    await expect(next.flush()).rejects.toThrow("no");
    vi.restoreAllMocks();
  });

  it("opens on a full disk that has kept the journal behind, and writes again only on top of the newest", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const before = storage.now;
    await vault.changePin(MAIN_PIN, "602214");
    storage.loseJournal(before);
    const full = (): Promise<void> => Promise.reject(new DOMException("full", "QuotaExceededError"));
    const write = vi.spyOn(storage.journal, "write").mockImplementation(full);
    const next = await restartWith("602214");
    expect(next.accounts()[0].privateKey).toBe(A.privateKey);
    next.set(A.address, "draft", "x");
    await expect(next.flush()).rejects.toThrow("full");
    write.mockRestore();
    vi.spyOn(storage.journal, "write").mockImplementationOnce(full); // there would be room for the change alone
    await expect(next.flush()).rejects.toThrow("full");
    await next.flush();
    storage = await storage.nextStart();
    expect((await restartWith("602214")).get(A.address, "draft")).toBe("x");
    vi.restoreAllMocks();
  });

  it("stays locked when the lock goes up while a PIN is being changed", async () => {
    const changing = vault.changePin(MAIN_PIN, "602214");
    vault.veil();
    expect(await changing).toBe("done");
    await vault.flush();
    expect([vault.state, vault.accounts().map((a) => a.privateKey).join("")]).toEqual(["veiled", ""]);
    expect(await vault.unlock(MAIN_PIN)).toEqual({ ok: false, reason: "wrong-pin" });
    expect((await vault.unlock("602214")).ok).toBe(true);
    expect(vault.accounts()[0].privateKey).toBe(A.privateKey);
  });

  it("notices that another tab has changed a PIN or removed the vault", async () => {
    const other = await restartWith(MAIN_PIN);
    other.setActive(B.address);
    await other.flush();
    expect(await vault.isUpToDate()).toBe(true);
    await other.setSeparatePin(MAIN_PIN, C.address, SEPARATE_PIN);
    expect(await vault.isUpToDate()).toBe(false);
    expect(await other.isUpToDate()).toBe(true);
    // Under the lock there is nothing that could be outdated: the PIN brings new keys.
    vault.veil();
    await vault.flush();
    expect(await vault.isUpToDate()).toBe(true);
    storage.removeItem(VAULT_KEY);
    expect(await other.isUpToDate()).toBe(false);
  });

  it("says when a change could not be saved, without telling what it was", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    storage.fullAt = storage.writes + 1;
    vault.set(A.address, "draft", "a very private draft");
    await expect(vault.flush()).rejects.toThrow();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private draft");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(A.address);
    // It is not forgotten: the next save writes it.
    await vault.flush();
    expect((await restartWith(MAIN_PIN)).get(A.address, "draft")).toBe("a very private draft");
    warn.mockRestore();
  });

  it("keeps what the full disk did not take, accounts too, and writes it in the order it was changed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failed = vi.fn();
    vault.onSaveFailed = failed;
    const D = testAccount(4);
    storage.fullFrom = storage.writes + 1;
    vault.addAccount(D.address, D.privateKey, 10);
    vault.set(null, "phase", "first");
    vault.removeAccount(C.address);
    await expect(vault.flush()).rejects.toThrow("full");
    expect(failed).toHaveBeenCalled();
    expect(addresses(await restartWith(MAIN_PIN))).toEqual([A.address, B.address, C.address]);

    vault.veil(); // the keys go, the changes wait on
    storage.fullFrom = Infinity;
    await vault.flush();
    await vault.unlock(MAIN_PIN);
    vault.set(null, "phase", "second");
    await vault.flush();
    const next = await restartWith(MAIN_PIN);
    expect(next.accounts().map((a) => a.privateKey)).toEqual([A.privateKey, B.privateKey, D.privateKey]);
    expect(next.get(null, "phase")).toBe("second");
    vi.restoreAllMocks();
  });
});

describe("the hardware key", () => {
  it("is needed for every PIN, so a copied file is of no use elsewhere", async () => {
    const device = new TestDeviceKey();
    storage = new TestStorage([sessions(A)]);
    await createVault({ pin: MAIN_PIN, disk: storage.disk, devices: [device], iterations: TEST_ITERATIONS }, () => undefined);
    const openWith = async (key: DeviceKey) => new Vault((await storage.nextStart()).disk, () => key).unlock(MAIN_PIN);
    expect((await openWith(device)).ok).toBe(true);

    const lost = { ok: false, reason: "device-key-lost" };
    expect(await openWith(noDeviceKey)).toEqual(lost);
    // Another phone, also one that has made a key of its own under the same name.
    const otherPhone = new TestDeviceKey();
    expect(await openWith(otherPhone)).toEqual(lost);
    await otherPhone.create();
    expect(await openWith(otherPhone)).toEqual({ ok: false, reason: "wrong-pin" });
    // Not a wrong PIN, and not gone either: it may answer again.
    device.isBroken = true;
    await expect(openWith(device)).rejects.toThrow("KEYSTORE");
    device.isBroken = false;
    expect((await openWith(device)).ok).toBe(true);
    await device.keepOnly(null);
    expect(await openWith(device)).toEqual(lost);
  });

  it("never learns the stretched PIN, only something made from it", async () => {
    const { deriveSlotKey } = await import("../vault-format");
    const { stretchPin, toBase64, fromBase64 } = await import("../crypto");
    const device = new TestDeviceKey();
    const { id: deviceKey, rounds } = await device.create();
    const seen: string[] = [];
    const derive = vi.spyOn(device, "derive").mockImplementation(async (_id, challenge) => {
      seen.push(toBase64(challenge));
      return new Uint8Array(32);
    });
    const kdf = { iterations: TEST_ITERATIONS, salt: "AAAAAAAAAAAAAAAAAAAAAA==", device: device.binding, deviceKey, rounds };
    await deriveSlotKey(MAIN_PIN, kdf, device);
    expect(derive).toHaveBeenCalledWith(deviceKey, expect.anything(), rounds);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(toBase64(await stretchPin(MAIN_PIN, fromBase64(kdf.salt), TEST_ITERATIONS)));
  });
});
