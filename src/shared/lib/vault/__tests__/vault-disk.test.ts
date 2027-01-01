import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultChangedError } from "../vault-disk";
import { vaultState, type JournalContent } from "../vault-journal";
import { RENEWAL_KEY, VAULT_KEY, VAULT_MARK_KEY, VAULT_TURN_KEY } from "../vault-keys";
import { TestStorage, stubLocks } from "./test-storage";

const DATA_KEY = `${VAULT_KEY}-data:abc`;
const SESSIONS = "forta-chat:sessions";
const VAULT = new Map([[DATA_KEY, "record-1"], [VAULT_KEY, "vault-1"]]);
const accounts = (...list: Array<[string, number]>): string =>
  JSON.stringify(list.map(([address, addedAt]) => ({ address, privateKey: `key of ${address}`, addedAt })));
const PLAIN: Array<[string, string]> = [[SESSIONS, accounts(["PA", 5])]];
const OTHERS: Array<[string, string]> = [["forta-chat:locale", "ru"], ["chat_pinned_rooms_PA", "[1]"]];
/** What there is after the PIN was turned off. */
const PLAIN_AGAIN = new Map([[SESSIONS, accounts(["PA", 5], ["PB", 6])], ["matrix_session:PB", "token"]]);

/** With a PIN, everything on the disk. `isApp`: Android or the desktop app, otherwise a browser. */
async function withVault(isApp = false): Promise<TestStorage> {
  const storage = new TestStorage([...PLAIN, ...OTHERS], null, isApp);
  await storage.disk.create(VAULT, Date.now());
  await storage.disk.removePlain();
  return storage.nextStart();
}
const passDays = (days: number): void => {
  const then = Date.now() + days * 24 * 60 * 60_000 + 60_000;
  vi.spyOn(Date, "now").mockReturnValue(then);
};
const vaultIn = (storage: TestStorage) => [storage.getItem(VAULT_KEY), storage.getItem(DATA_KEY)];
const plainIn = (storage: TestStorage) => [...PLAIN_AGAIN.keys()].map((key) => storage.getItem(key));
const vaultOf = (content: JournalContent | null) =>
  new Map([...(content?.entries ?? [])].filter(([key]) => key !== VAULT_TURN_KEY));

beforeEach(stubLocks);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("without a PIN", () => {
  it("a start writes nothing and makes no journal", async () => {
    const storage = new TestStorage([...PLAIN, ...OTHERS]);
    expect(await storage.disk.recover()).toBe(false);
    expect([storage.writes, storage.journal.content]).toEqual([0, null]);
  });

  it("a journal that was left empty is removed", async () => {
    const storage = new TestStorage(PLAIN, { state: null, entries: new Map(), snapshot: null });
    await storage.disk.recover();
    expect([storage.journal.content, ...storage.map]).toEqual([null, ...PLAIN]);
  });
});

describe.each([["a browser", false], ["the apps", true]])("in %s", (_name, isApp) => {
  describe("a change of the vault", () => {
    it("is in the journal before localStorage gets it", async () => {
      const storage = await withVault(isApp);
      await storage.disk.commit(new Map([[VAULT_KEY, "vault-2"], [DATA_KEY, null]]));
      const order = storage.moments.map(({ local, journal }) =>
        [journal?.entries.get(VAULT_KEY), local.get(VAULT_KEY)].join());
      expect([...new Set(order)]).toEqual(["vault-1,vault-1", "vault-2,vault-1", "vault-2,vault-2"]);
      expect(storage.journal.content?.entries.has(DATA_KEY)).toBe(false);
    });

    it("is in neither when either of them cannot take it", async () => {
      const change = new Map([[DATA_KEY, "record-2"], [VAULT_KEY, "vault-2"]]);
      for (const failing of [1, 2, 3, 4]) { // the journal, three entries
        for (const isFullForGood of [false, true]) { // then it cannot be taken back in the journal either
          const storage = await withVault(isApp);
          const when = `write ${failing}${isFullForGood ? " and the journal from then on" : ""}`;
          storage.fullAt = storage.writes + failing;
          const write = storage.journal.write.bind(storage.journal);
          let changes = 0;
          vi.spyOn(storage.journal, "write").mockImplementation((next) =>
            ++changes > 1 && isFullForGood ? Promise.reject(new Error("full")) : write(next));
          await expect(storage.disk.commit(change), when).rejects.toThrow("full");
          for (const now of [storage, await storage.nextStart()]) expect(vaultIn(now), when).toEqual(["vault-1", "record-1"]);
        }
      }
    });

    it("does not turn into the whole vault when the journal has just been lost", async () => {
      const storage = await withVault(isApp);
      storage.loseJournal();
      await storage.disk.commit(new Map([[DATA_KEY, "record-2"]]));
      const next = await storage.nextStart();
      expect(vaultIn(next)).toEqual(["vault-1", "record-2"]);
      expect(next.journal.content?.entries.get(VAULT_KEY)).toBe("vault-1");
    });
  });

  describe("before a change", () => {
    it("localStorage gets what another tab has written, and only then something is written", async () => {
      const storage = await withVault(isApp);
      const late = storage.otherTab();
      await storage.disk.commit(new Map([[VAULT_KEY, "vault-2"], [DATA_KEY, null], [`${VAULT_KEY}-data:new`, "n"]]));
      expect(vaultIn(late)).toEqual(["vault-1", "record-1"]);
      await late.disk.catchUp();
      expect([...vaultIn(late), late.getItem(`${VAULT_KEY}-data:new`)]).toEqual(["vault-2", null, "n"]);
      const { writes } = late;
      await late.disk.catchUp();
      expect(late.writes).toBe(writes);
    });

    it("goes on with localStorage when the journal is empty or does not answer", async () => {
      const storage = await withVault(isApp);
      storage.loseJournal();
      await storage.disk.catchUp();
      expect(vaultIn(storage)).toEqual(["vault-1", "record-1"]);
      vi.useFakeTimers();
      vi.spyOn(storage.journal, "read").mockReturnValue(new Promise(() => undefined));
      const caughtUp = storage.disk.catchUp();
      await vi.advanceTimersByTimeAsync(3000);
      await caughtUp;
      vi.useRealTimers();
      expect(vaultIn(storage)).toEqual(["vault-1", "record-1"]);
    });
  });

  describe("a start after a kill", () => {
    it("brings localStorage up to the journal, stray records included", async () => {
      const storage = await withVault(isApp);
      const old = new Map(storage.map).set(`${VAULT_KEY}-data:stray`, "x");
      await storage.disk.commit(new Map([[VAULT_KEY, "vault-2"], [DATA_KEY, null], [`${VAULT_KEY}-data:new`, "n"]]));
      const next = new TestStorage(old, storage.journal.content, isApp);
      expect(await next.disk.recover()).toBe(false);
      expect([...next.map].filter(([key]) => key.startsWith(VAULT_KEY)).sort()).toEqual([
        [VAULT_KEY, "vault-2"], [`${VAULT_KEY}-data:new`, "n"], [VAULT_TURN_KEY, storage.getItem(VAULT_TURN_KEY)],
        [VAULT_MARK_KEY, storage.getItem(VAULT_MARK_KEY)], [RENEWAL_KEY, "wanted"],
      ].sort());
    });

    it("writes nothing when there is nothing to make up for", async () => {
      const again = await (await withVault(isApp)).nextStart();
      expect(again.writes).toBe(0);
    });

    it("fills a journal that was lost or cannot be read from localStorage", async () => {
      const storage = await withVault(isApp);
      const incomplete = { state: vaultState("on", "m"), entries: new Map([[DATA_KEY, "?"]]), snapshot: null };
      for (const broken of [null, { state: null, entries: new Map(), snapshot: null }, incomplete]) {
        const next = new TestStorage(storage.map, broken, isApp);
        expect(await next.disk.recover()).toBe(false);
        expect(vaultIn(next)).toEqual(["vault-1", "record-1"]);
        expect(next.journal.content?.state).toMatchObject({ kind: "on", mark: storage.getItem(VAULT_MARK_KEY) });
        expect(vaultOf(next.journal.content)).toEqual(VAULT);
      }
    });

    it("knows old plain copies by the mark, but never takes away an account that was added later", async () => {
      const storage = await withVault(isApp);
      const old = new TestStorage([...PLAIN, ...OTHERS], storage.journal.content, isApp);
      await old.disk.recover();
      expect([old.getItem(SESSIONS), old.getItem(VAULT_KEY), old.disk.isRenewalWanted]).toEqual([null, "vault-1", true]);

      const added = accounts(["PNew", Date.now() + 1000]);
      for (const state of [vaultState("on", "m"), vaultState("off", "m"), vaultState("none", "m")]) {
        const content = { state, entries: state.kind === "none" ? new Map() : VAULT, snapshot: null };
        const next = new TestStorage([[SESSIONS, added]], content, isApp);
        await next.disk.recover();
        expect(next.getItem(SESSIONS), state.kind).toBe(added);
      }
    });
  });

  describe("a PIN that was turned off", () => {
    it("goes from localStorage before its records: should the journal be lost, one without them would count", async () => {
      const storage = await withVault(isApp);
      await storage.disk.retire(PLAIN_AGAIN);
      expect(vaultIn(storage)).toEqual([null, null]);
      for (const { local } of storage.moments) if (local.has(VAULT_KEY)) expect(local.has(DATA_KEY)).toBe(true);
    });

    it("leaves keys in localStorage at every moment, and the mark there says that the vault has gone", async () => {
      const storage = await withVault(isApp);
      const before = storage.getItem(VAULT_MARK_KEY);
      await storage.disk.retire(PLAIN_AGAIN);
      for (const { local } of storage.moments) {
        expect(local.has(VAULT_KEY) || local.get(SESSIONS) === PLAIN_AGAIN.get(SESSIONS)).toBe(true);
        if (local.get(VAULT_MARK_KEY) !== before) expect(local.has(VAULT_KEY)).toBe(false);
      }
    });

    it("has not gone for a localStorage that shows the vault next to the mark, as damaged files can", async () => {
      const storage = await withVault(isApp);
      await storage.disk.retire(PLAIN_AGAIN);
      for (const [key, value] of VAULT) storage.setItem(key, value);
      const next = await storage.nextStart();
      expect([next.disk.isGivenUp, ...vaultIn(next)]).toEqual(isApp ? [false, null, null] : [true, "vault-1", "record-1"]);
    });

    it("stays on, now and at the next start, when that cannot be written", async () => {
      for (const failing of [1, 2, 3, 4, 5, 6]) { // the journal, the renewal, two plain copies, the turn, the mark
        for (const isFullForGood of [false, true]) {
          const storage = await withVault(isApp);
          const when = `write ${failing}${isFullForGood ? " and the journal from then on" : ""}`;
          storage.fullAt = storage.writes + failing;
          const write = storage.journal.write.bind(storage.journal);
          let changes = 0;
          vi.spyOn(storage.journal, "write").mockImplementation((next) =>
            ++changes > 1 && isFullForGood ? Promise.reject(new Error("full")) : write(next));
          await expect(storage.disk.retire(PLAIN_AGAIN), when).rejects.toThrow("full");
          for (const now of [storage, await storage.nextStart()]) {
            expect([...vaultIn(now), ...plainIn(now), now.disk.isGivenUp], when).toEqual(["vault-1", "record-1", null, null, false]);
          }
        }
      }
    });

    it("is forgotten by a browser after a day, not before; an app keeps the plain copies", async () => {
      const storage = await withVault(isApp);
      await storage.disk.saveSnapshot();
      await storage.disk.retire(PLAIN_AGAIN);
      const soon = await storage.nextStart();
      const kept = soon.journal.content;
      expect(kept?.state).toMatchObject(isApp ? { kind: "off", plain: [...PLAIN_AGAIN] } : { kind: "off" });
      passDays(1);
      const later = await soon.nextStart();
      expect(later.journal.content).toEqual(isApp ? { ...kept, snapshot: null } : null);
      const own = [VAULT_MARK_KEY, VAULT_TURN_KEY];
      expect([...later.map.keys()].filter((key) => !own.includes(key)).sort())
        .toEqual([...PLAIN_AGAIN.keys(), ...OTHERS.map(([key]) => key)].sort());
    });
  });

  describe("new files for localStorage", () => {
    async function withSnapshot(): Promise<TestStorage> {
      const storage = await withVault(isApp);
      expect(storage.disk.isRenewalWanted).toBe(true);
      await storage.disk.saveSnapshot();
      return storage;
    }
    /** What Android does at the start of the app: localStorage has other files. */
    const withNewFiles = (storage: TestStorage) => new TestStorage([], storage.journal.content, isApp);

    it("are filled with the vault and everything else, and the page is told", async () => {
      const next = withNewFiles(await withSnapshot());
      expect(await next.disk.recover()).toBe(true);
      expect([...next.map].filter(([key]) => !key.startsWith(VAULT_KEY)).sort()).toEqual([...OTHERS].sort());
      expect(vaultIn(next)).toEqual(["vault-1", "record-1"]);
      expect(next.disk.isRenewalWanted).toBe(false);
      expect(await next.disk.recover()).toBe(false);
    });

    it("are filled again after a kill in the middle, until the vault is in them", async () => {
      const next = withNewFiles(await withSnapshot());
      await next.disk.recover();
      for (let written = 0; written <= next.now; written++) {
        const again = next.killed(next.now, written);
        const hadVault = again.getItem(VAULT_KEY) !== null;
        expect(await again.disk.recover(), `localStorage as after ${written}`).toBe(!hadVault);
        expect(again.map, `localStorage as after ${written}`).toEqual(expect.objectContaining({ size: next.map.size }));
        expect(again.disk.isRenewalWanted).toBe(false);
      }
    });

    it("are still wanted when a kill has only brought the old state back", async () => {
      const next = new TestStorage([...PLAIN, ...OTHERS], (await withSnapshot()).journal.content, isApp);
      expect(await next.disk.recover()).toBe(false);
      expect([next.disk.isRenewalWanted, next.getItem(SESSIONS)]).toEqual([true, null]);
    });

    it("leave a copy of the settings in the journal for a day", async () => {
      const next = withNewFiles(await withSnapshot());
      await next.disk.recover();
      expect((await next.nextStart()).journal.content?.snapshot).toEqual(new Map(OTHERS));
      passDays(1);
      const later = await next.nextStart();
      expect([later.journal.content?.snapshot, later.getItem(RENEWAL_KEY)]).toEqual([null, null]);
      expect(vaultIn(later)).toEqual(["vault-1", "record-1"]);
    });

    it("the copy has neither secrets nor the vault, and is written again only when something has changed", async () => {
      const storage = await withVault(isApp);
      storage.setItem("bastyon-chat:draft:!room", "a draft");
      await storage.disk.saveSnapshot();
      expect(storage.journal.content?.snapshot).toEqual(new Map(OTHERS));
      const { writes } = storage;
      await storage.disk.saveSnapshot();
      expect(storage.writes).toBe(writes);
      storage.setItem("forta-chat:locale", "en");
      await storage.disk.saveSnapshot();
      expect(storage.journal.content?.snapshot?.get("forta-chat:locale")).toBe("en");
    });
  });
});

describe("the PIN was turned off and the browser killed before localStorage had it", () => {
  async function killed(): Promise<TestStorage> {
    const storage = await withVault();
    const first = storage.now;
    await storage.disk.retire(PLAIN_AGAIN);
    return storage.nextStart(storage.now, first);
  }

  it("the vault counts again: nothing plain may be in a database", async () => {
    const late = await killed();
    expect([late.disk.isGivenUp, ...vaultIn(late), ...plainIn(late)]).toEqual([true, "vault-1", "record-1", null, null]);
    expect(late.dump()).not.toContain("key of");
    // Not only once: until somebody opens it.
    expect((await late.nextStart()).disk.isGivenUp).toBe(true);
    await late.disk.retire(PLAIN_AGAIN);
    const next = await late.nextStart();
    expect([next.disk.isGivenUp, ...vaultIn(next), ...plainIn(next)]).toEqual([false, null, null, ...PLAIN_AGAIN.values()]);
  });

  it("stays turned off for the next start when finishing it fails", async () => {
    const late = await killed();
    late.fullAt = late.writes + 2;
    await expect(late.disk.retire(PLAIN_AGAIN)).rejects.toThrow("full");
    expect((await late.nextStart()).disk.isGivenUp).toBe(true);
  });

  it("only then a page may go on with the vault; any other starts anew", async () => {
    const storage = await withVault();
    const slow = storage.otherTab();
    const first = storage.now;
    await storage.disk.retire(PLAIN_AGAIN);
    await expect(slow.disk.catchUp()).rejects.toThrow(VaultChangedError);
    await expect(storage.disk.catchUp()).rejects.toThrow(VaultChangedError);
    const again = await storage.nextStart(storage.now, first);
    await again.disk.catchUp();
    await again.disk.clear();
    await expect(again.disk.catchUp()).rejects.toThrow(VaultChangedError);
  });
});

describe("the PIN was turned off and the app killed before localStorage had it", () => {
  /** With the localStorage of the moment before, or the one of `local`. */
  async function killed(local?: Iterable<[string, string]>): Promise<[TestStorage, boolean]> {
    const storage = await withVault(true);
    await storage.disk.saveSnapshot();
    const before = local ?? [...storage.map];
    await storage.disk.retire(PLAIN_AGAIN);
    const next = new TestStorage(before, storage.journal.content, true);
    return [next, await next.disk.recover()];
  }

  it("the next start has the plain copies from the journal, and nobody is asked for a PIN", async () => {
    const [next, isAnew] = await killed();
    expect([isAnew, next.disk.isGivenUp]).toEqual([true, false]);
    expect([...vaultIn(next), ...plainIn(next)]).toEqual([null, null, ...PLAIN_AGAIN.values()]);
    expect(next.getItem("forta-chat:locale")).toBe("ru");
    const { writes } = next;
    expect([await next.disk.recover(), next.writes]).toEqual([false, writes]);
  });

  it("the vault is not in the journal any more: that has one readable copy, not two", async () => {
    const [next] = await killed();
    expect(vaultOf(next.journal.content)).toEqual(new Map());
  });

  it("old plain copies go, those of an account that has signed out under the PIN too", async () => {
    const [next] = await killed([[SESSIONS, accounts(["PA", 5], ["POld", 3])], ["matrix_session:POld", "old"]]);
    expect([...plainIn(next), next.getItem("matrix_session:POld")]).toEqual([...PLAIN_AGAIN.values(), null]);
  });

  it("an account that was added since stays, and only what is missing comes", async () => {
    const added = accounts(["PA", 5], ["PNew", Date.now() + 60_000]);
    const [next] = await killed([[SESSIONS, added], ["matrix_session:PNew", "new"]]);
    expect([next.getItem(SESSIONS), next.getItem("matrix_session:PNew"), next.getItem("matrix_session:PB")])
      .toEqual([added, "new", "token"]);
  });

  it("new files get the settings as well", async () => {
    const [next, isAnew] = await killed([]);
    expect([isAnew, ...plainIn(next)]).toEqual([true, ...PLAIN_AGAIN.values()]);
    expect([...next.map.keys()].filter((key) => !key.startsWith(VAULT_KEY)).sort())
      .toEqual([...PLAIN_AGAIN.keys(), ...OTHERS.map(([key]) => key)].sort());
  });

  it("on a full disk the page starts anew once, not again and again, and a later start puts that right", async () => {
    const storage = await withVault(true);
    const first = storage.now;
    await storage.disk.retire(PLAIN_AGAIN);
    const next = storage.killed(storage.now, first);
    const write = vi.spyOn(next.journal, "write").mockRejectedValue(new Error("full"));
    expect([await next.disk.recover(), await next.disk.recover()]).toEqual([true, false]);
    expect([...vaultIn(next), ...plainIn(next)]).toEqual([null, null, ...PLAIN_AGAIN.values()]);
    write.mockRestore();
    expect(await next.disk.recover()).toBe(false);
    expect(next.getItem(VAULT_MARK_KEY)).toBe(next.journal.content?.state?.mark);
  });

  it("does not need much room in localStorage: the vault goes first", async () => {
    const storage = await withVault(true);
    const first = storage.now;
    await storage.disk.retire(PLAIN_AGAIN);
    const next = storage.killed(storage.now, first);
    const sizes: number[] = [];
    vi.spyOn(next, "setItem").mockImplementation((key, value) => {
      next.map.set(key, value);
      sizes.push([...next.map].join("").length);
    });
    const before = [...next.map].join("").length;
    await next.disk.recover();
    expect(next.getItem(SESSIONS)).not.toBeNull();
    expect(sizes[0]).toBeLessThan(before + PLAIN_AGAIN.get(SESSIONS)!.length);
  });

  it("when a PIN is set again, the plain copies leave the journal, and come back if that fails", async () => {
    const [next] = await killed();
    const again = new Map([[VAULT_KEY, "vault-2"]]);
    const takeBack = await next.disk.create(again, Date.now());
    expect(JSON.stringify(next.journal.content?.state)).not.toContain("key of");
    await takeBack();
    expect(next.journal.content?.state).toMatchObject({ kind: "off", plain: [...PLAIN_AGAIN] });
    await next.disk.create(again, Date.now());
    await next.disk.removePlain();
    expect(next.dump()).not.toContain("key of");
  });
});

describe("accounts that change soon after the PIN was turned off", () => {
  async function withoutPin(isApp = true): Promise<TestStorage> {
    const storage = await withVault(isApp);
    await storage.disk.retire(PLAIN_AGAIN);
    return storage.nextStart();
  }
  const sessionsAfterKill = async (storage: TestStorage): Promise<string | null> =>
    (await new TestStorage([], storage.journal.content, true).nextStart()).getItem(SESSIONS);

  it("change in the journal as well: one that was added is safe, one that has signed out does not return", async () => {
    const storage = await withoutPin();
    const added = accounts(["PA", 5], ["PB", 6], ["PC", Date.now()]);
    storage.setItem(SESSIONS, added);
    await storage.disk.followPlain();
    expect(await sessionsAfterKill(storage)).toBe(added);
    storage.setItem(SESSIONS, "[]");
    storage.removeItem("matrix_session:PB");
    await storage.disk.followPlain();
    expect(await sessionsAfterKill(storage)).toBe("[]");
    expect(storage.dump()).not.toMatch(/key of|token/);
  });

  it("are left alone with a PIN, without a journal and in a browser", async () => {
    const browser = await withoutPin(false);
    for (const storage of [new TestStorage(PLAIN, null, true), await withVault(true), browser]) {
      const { writes } = storage;
      await storage.disk.followPlain();
      expect(storage.writes).toBe(writes);
    }
    expect(browser.dump().split("key of").length).toBe(3); // the two in localStorage
  });

  it("are signed in and out even if the journal does not take it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = await withoutPin();
    storage.fullFrom = 0;
    await storage.disk.followPlain();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("a browser that has lost the last changes of its database", () => {
  /** The database is as before `change`, localStorage as after it. */
  async function lost(change: (storage: TestStorage) => Promise<unknown>, from = withVault()): Promise<TestStorage> {
    const storage = await from;
    const before = storage.journal.content;
    await change(storage);
    return new TestStorage(storage.map, before);
  }
  const commit = (storage: TestStorage): Promise<void> =>
    storage.disk.commit(new Map([[VAULT_KEY, "vault-2"], [DATA_KEY, "record-2"]]));

  it("goes on with localStorage, which is newer, and repairs the database", async () => {
    const next = await lost(commit);
    await next.disk.recover();
    expect(vaultIn(next)).toEqual(["vault-2", "record-2"]);
    expect(vaultOf(next.journal.content)).toEqual(new Map([[VAULT_KEY, "vault-2"], [DATA_KEY, "record-2"]]));
  });

  it("the same in the middle of a session", async () => {
    const storage = await withVault();
    const before = storage.journal.content;
    await commit(storage);
    storage.journal.content = before;
    await storage.disk.catchUp();
    await storage.disk.commit(new Map([[`${VAULT_KEY}-data:new`, "n"]]));
    expect(vaultIn(storage)).toEqual(["vault-2", "record-2"]);
    expect(vaultOf(storage.journal.content).size).toBe(3);
  });

  it("does not take the vault of a PIN that was turned off before for the one that was set since", async () => {
    for (const end of ["retire", "clear"] as const) {
      const storage = await withVault();
      await (end === "retire" ? storage.disk.retire(PLAIN_AGAIN) : storage.disk.clear());
      const next = await lost(async (now) => {
        await now.disk.create(new Map([[VAULT_KEY, "vault-2"]]), Date.now());
        await now.disk.removePlain();
      }, Promise.resolve(storage));
      await next.disk.recover();
      expect([next.getItem(VAULT_KEY), next.disk.isGivenUp], end).toEqual(["vault-2", false]);
      expect(next.journal.content).toMatchObject({ state: { kind: "on", mark: next.getItem(VAULT_MARK_KEY) } });
    }
  });

  it("does not ask for a PIN that was turned off, and keeps what it has of the vault for a day", async () => {
    const next = await lost((storage) => storage.disk.retire(PLAIN_AGAIN));
    await next.disk.recover();
    expect([...vaultIn(next), ...plainIn(next)]).toEqual([null, null, ...PLAIN_AGAIN.values()]);
    expect(next.journal.content).toMatchObject({ state: { kind: "off", mark: next.getItem(VAULT_MARK_KEY) } });
    expect(vaultOf(next.journal.content)).toEqual(VAULT);
    passDays(1);
    const later = await next.nextStart();
    expect(later.journal.content).toBeNull();
  });

  it("does not go back to the PIN of before when a new one was only half written to localStorage", async () => {
    const storage = await withVault();
    await storage.disk.retire(PLAIN_AGAIN);
    const off = storage.now;
    storage.loseJournal();
    await storage.disk.create(new Map([[DATA_KEY, "record-2"], [VAULT_KEY, "vault-2"]]), Date.now());
    for (const { local } of storage.moments.slice(off + 1)) {
      const next = new TestStorage(local, storage.moments[off].journal);
      await next.disk.recover();
      expect([next.disk.isGivenUp, next.getItem(VAULT_KEY)], [...local.keys()].join()).toEqual([false, local.get(VAULT_KEY) ?? null]);
    }
  });

  it("goes by the order of the changes, not by the clock", async () => {
    const storage = await withVault();
    vi.spyOn(Date, "now").mockReturnValue(1000); // set back by years
    const next = await lost(commit, Promise.resolve(storage));
    await next.disk.recover();
    expect(vaultIn(next)).toEqual(["vault-2", "record-2"]);
  });

  it("a localStorage without any key is never the better copy", async () => {
    const next = await lost((storage) => storage.disk.clear());
    await next.disk.recover();
    expect(vaultIn(next)).toEqual(["vault-1", "record-1"]);
  });
});

it("erasing the device removes the journal, and cannot fail", async () => {
  const storage = await withVault(true);
  await storage.disk.erase();
  expect(storage.journal.content).toBeNull();
  storage.fullFrom = 0;
  await storage.disk.erase();
});
