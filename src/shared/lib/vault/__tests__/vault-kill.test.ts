/**
 * The app can be killed at any moment, and then localStorage may be as it was
 * minutes ago. Whatever happens: every key is there at the next start, and what
 * the app has confirmed is in force. (That a kill does this to localStorage was
 * measured with a real WebView; see docs/pin-lock.md.)
 *
 * In the apps the journal is a file, which is always right, and localStorage can
 * lose anything. In a browser it is a database, and either of the two can lose
 * something, but not both at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { absorbLeftovers, createVault, discardVault, dissolveVault } from "../migration";
import { isPlainSecret } from "../secret-storage";
import { Vault } from "../vault";
import { VaultDisk } from "../vault-disk";
import { VAULT_KEY, VAULT_TURN_KEY } from "../vault-keys";
import { MAIN_PIN, SEPARATE_PIN, TEST_ITERATIONS, TestDeviceKey, TestStorage, stubLocks, testAccount } from "./test-storage";

const [A, B, C, D] = [1, 2, 3, 4].map(testAccount);
const NEXT_PIN = "161803";
const PINS = [MAIN_PIN, SEPARATE_PIN, NEXT_PIN];
const DAY = 25 * 60 * 60_000;
const RUNS = 150;

let device: TestDeviceKey;
let time: number;
beforeEach(() => {
  stubLocks();
  device = new TestDeviceKey();
  time = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => ++time);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Account = { address: string; privateKey: string };
const nameOf = (privateKey: string): string => "?ABCDEFGHI"[Number(privateKey[0])];

const SESSIONS = "forta-chat:sessions";
const KINDS: Array<[string, boolean]> = [["a browser", false], ["the apps", true]];

const plainApp = (isApp: boolean, ...accounts: Account[]): TestStorage => new TestStorage([
  [SESSIONS, JSON.stringify(accounts.map((a, i) => ({ ...a, addedAt: i + 1, accessToken: "syt_1" })))],
  ["forta-chat:activeAccount", JSON.stringify(accounts[0].address)],
  ["forta-chat:locale", "ru"],
], null, isApp);
const plainSessions = (storage: TestStorage) => JSON.parse(storage.getItem(SESSIONS) ?? "[]") as Account[];

/** What there is for whoever starts the app and tries every PIN. */
async function look(storage: TestStorage): Promise<string> {
  if (storage.getItem(VAULT_KEY) === null) {
    return `no PIN: ${plainSessions(storage).map((s) => nameOf(s.privateKey)).sort().join("")}`;
  }
  const found = await Promise.all(PINS.map(async (pin) => {
    const vault = new Vault((await storage.nextStart()).disk, () => device);
    const result = await vault.unlock(pin);
    if (!result.ok) return result.reason === "wrong-pin" ? "" : result.reason;
    return `${pin}: ${vault.accounts().map((a) => nameOf(a.privateKey)).sort().join("")}`;
  }));
  return found.filter(Boolean).join(", ");
}

const setPin = (storage: TestStorage, pin = MAIN_PIN): Promise<Vault> =>
  createVault({ pin, disk: storage.disk, devices: [device], iterations: TEST_ITERATIONS }, () => undefined);

async function open(storage: TestStorage, pin: string): Promise<Vault> {
  const vault = new Vault(storage.disk, () => device);
  expect((await vault.unlock(pin)).ok).toBe(true);
  await vault.flush();
  return vault;
}

/** What app-lock.ts does once a PIN has opened the vault. Null: there is no PIN any more. */
async function settle(vault: Vault, { disk }: TestStorage, wasGivenUp: boolean): Promise<Vault | null> {
  await absorbLeftovers(vault, disk);
  if (wasGivenUp && vault.scope === "main") {
    await dissolveVault(vault, disk, () => undefined);
    return null;
  }
  await device.keepOnly(vault.deviceKey);
  return vault;
}

describe.each(KINDS)("killed after any write in %s, with localStorage as old as it can be", (_kind, isApp) => {
  interface Transition {
    /** The app before, everything of it on the disk. */
    from: () => Promise<TestStorage>;
    run: (storage: TestStorage) => Promise<unknown>;
    before: string;
    after: string;
  }
  const withPin = async (): Promise<TestStorage> => {
    const storage = plainApp(isApp, A, B);
    await setPin(storage);
    return storage.nextStart();
  };
  const withBoth = async (): Promise<TestStorage> => {
    const storage = await withPin();
    await (await open(storage, MAIN_PIN)).setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    return storage.nextStart();
  };
  const inVault = (change: (vault: Vault) => unknown, pin = MAIN_PIN) => async (storage: TestStorage) => {
    const vault = await open(storage, pin);
    await change(vault);
    await vault.flush();
  };
  const turnOff = async (storage: TestStorage): Promise<void> => {
    await dissolveVault(await open(storage, MAIN_PIN), storage.disk, () => undefined);
  };

  const transitions: Record<string, Transition> = {
    "setting the first PIN": {
      from: async () => plainApp(isApp, A, B), run: setPin,
      before: "no PIN: AB", after: "314159: AB",
    },
    "changing it": {
      from: withPin, run: inVault((v) => v.changePin(MAIN_PIN, NEXT_PIN)),
      before: "314159: AB", after: "161803: AB",
    },
    "giving an account a PIN of its own": {
      from: withPin, run: inVault((v) => v.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN)),
      before: "314159: AB", after: "314159: AB, 271828: B",
    },
    "changing that one": {
      from: withBoth, run: inVault((v) => v.changePin(SEPARATE_PIN, NEXT_PIN), SEPARATE_PIN),
      before: "314159: AB, 271828: B", after: "314159: AB, 161803: B",
    },
    "moving it to another account": {
      from: withBoth, run: inVault((v) => v.setSeparatePin(MAIN_PIN, A.address, NEXT_PIN)),
      before: "314159: AB, 271828: B", after: "314159: AB, 161803: A",
    },
    "removing it": {
      from: withBoth, run: inVault((v) => v.removeSeparatePin(MAIN_PIN)),
      before: "314159: AB, 271828: B", after: "314159: AB",
    },
    "adding an account": {
      from: withBoth, run: inVault((v) => v.addAccount(C.address, C.privateKey, 9)),
      before: "314159: AB, 271828: B", after: "314159: ABC, 271828: B",
    },
    "adding one under the separate PIN": {
      from: withBoth, run: inVault((v) => v.addAccount(C.address, C.privateKey, 9), SEPARATE_PIN),
      before: "314159: AB, 271828: B", after: "314159: ABC, 271828: BC",
    },
    "signing out of one": {
      from: withBoth, run: inVault((v) => v.removeAccount(B.address)),
      before: "314159: AB, 271828: B", after: "314159: A, 271828: ",
    },
    "turning the PIN off": {
      from: withBoth, run: turnOff,
      before: "314159: AB, 271828: B", after: "no PIN: AB",
    },
  };

  it.each(Object.entries(transitions))("%s", async (name, { from, run, before, after }) => {
    const storage = await from();
    expect(await look(storage)).toBe(before);
    const first = storage.now;
    await run(storage);
    const done = storage.now;
    expect(await look(await storage.nextStart())).toBe(after);

    const seen = new Set<string>();
    for (let at = first; at <= done; at++) {
      for (let written = first; written <= at; written++) {
        const next = await storage.nextStart(at, written);
        const found = await look(next);
        const when = `killed after write ${at} of ${done}, localStorage as after ${written}`;
        expect([before, after], when).toContain(found);
        seen.add(found);
        if (at < done || found === after) continue;
        // Confirmed, and not in force: only the way back to plain storage may have to be finished, in a browser.
        expect([name, next.disk.isGivenUp, isApp], when).toEqual(["turning the PIN off", true, false]);
        expect(await settle(await open(next, MAIN_PIN), next, true)).toBeNull();
        expect(await look(await next.nextStart()), when).toBe(after);
      }
    }
    expect([...seen].sort()).toEqual([before, after].sort());
  });

  it("the last sign-out: nothing comes back, neither from the vault nor from before the PIN", async () => {
    const storage = plainApp(isApp, A);
    const vault = await setPin(storage);
    const locked = storage.now;
    vault.removeAccount(A.address);
    expect(await discardVault(vault, storage.disk, () => undefined)).toBe(true);
    const done = storage.now;
    for (let at = locked; at <= done; at++) {
      for (let written = 0; written <= at; written++) {
        const found = await look(await storage.nextStart(at, written));
        const when = `killed after write ${at} of ${done}, localStorage as after ${written}`;
        expect(at === done ? ["no PIN: "] : ["314159: A", "314159: ", "no PIN: "], when).toContain(found);
      }
    }
  });
});

describe.each(KINDS)("any sequence of changes, kills and days in %s", (_kind, isApp) => {
  /** What the user has been told. */
  interface Told { main: string | null; separate: string | null; accounts: string[]; separateAccounts: string[] }
  const view = ({ main, separate, accounts, separateAccounts }: Told): string => {
    const all = [...accounts].sort().join("");
    if (!main) return `no PIN: ${all}`;
    return PINS.flatMap((pin) => {
      if (pin === main) return [`${pin}: ${all}`];
      return pin === separate ? [`${pin}: ${[...separateAccounts].sort().join("")}`] : [];
    }).join(", ");
  };
  const byName: Record<string, Account> = { A, B, C, D };

  function random(seed: number) {
    let state = seed;
    const next = (): number => { // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number): number => Math.floor(next() * n);
    return { below, pick: <T>(list: readonly T[]): T => list[below(list.length)], chance: (p: number) => next() < p };
  }

  async function live(seed: number): Promise<string[]> {
    const { below, pick, chance } = random(seed);
    const log: string[] = [];
    let storage = plainApp(isApp, A, B);
    let told: Told = { main: null, separate: null, accounts: ["A", "B"], separateAccounts: [] };
    /** As it was when the PIN was last turned off: until that is on the disk, a browser asks for it once more. */
    let beforeOff: Told | null = null;
    let vault: Vault | null = null;
    /** localStorage is on the disk at least up to here. */
    let written = 0;
    /** Without a PIN: from which write on localStorage says what. */
    let plain: Array<[number, Told]> = [[0, told]];
    /** At the next start the system replaces the files of localStorage. */
    let getsNewFiles = false;

    type Choice = [string, Told, () => Promise<unknown>];
    /** One thing the user does, as [what they are told afterwards, doing it]. */
    function choose(): Choice {
      const missing = Object.keys(byName).filter((name) => !told.accounts.includes(name));
      const chosen = pick(told.accounts);
      const isOnly = told.accounts.length === 1;
      const without = (names: string[]) => names.filter((name) => name !== chosen);
      if (!vault) {
        const pin = pick(PINS);
        const change = (accounts: Account[]) => async (): Promise<void> => { // session-store.ts, session-manager.ts
          storage.setItem(SESSIONS, JSON.stringify(accounts));
          await storage.disk.followPlain();
        };
        const choices: Choice[] = [
          ["nothing", told, async () => undefined],
          [`set ${pin}`, { ...told, main: pin }, async () => { vault = await setPin(storage, pin); }],
          [`set ${pin}`, { ...told, main: pin }, async () => { vault = await setPin(storage, pin); }],
        ];
        if (missing.length > 0) {
          const name = pick(missing);
          const added = { ...byName[name], addedAt: Date.now() };
          choices.push([`plain add ${name}`, { ...told, accounts: [...told.accounts, name] }, change([...plainSessions(storage), added])]);
        }
        if (!isOnly) {
          const rest = plainSessions(storage).filter(({ address }) => address !== byName[chosen].address);
          choices.push([`plain remove ${chosen}`, { ...told, accounts: without(told.accounts) }, change(rest)]);
        }
        return pick(choices);
      }
      const here = vault;
      const main = told.main!;
      const free = PINS.filter((pin) => pin !== main && pin !== told.separate);
      const choices: Choice[] = [
        [`change to ${free[0]}`, { ...told, main: free[0] }, () => here.changePin(main, free[0])],
        ["draft", told, async () => { here.set(byName[told.accounts[0]].address, "draft", String(seed)); await here.flush(); }],
        ["off", { main: null, separate: null, accounts: told.accounts, separateAccounts: [] }, async () => {
          await dissolveVault(here, storage.disk, () => undefined);
          vault = null;
          getsNewFiles = false;
        }],
      ];
      // Another tab does it. This one does not hear of it, which in a browser it would.
      const elsewhere = async (change: (tab: Vault) => void): Promise<void> => {
        const tab = await open(storage, main);
        change(tab);
        await tab.flush();
      };
      const knows = (name: string): boolean => here.accounts().some(({ address }) => address === byName[name].address);
      const pin = told.separate ?? free[0];
      choices.push([`${pin} for ${chosen}`, { ...told, separate: pin, separateAccounts: [chosen] },
        () => here.setSeparatePin(main, byName[chosen].address, pin)]);
      if (told.separate) {
        choices.push(["no separate", { ...told, separate: null, separateAccounts: [] }, () => here.removeSeparatePin(main)]);
      }
      if (missing.length > 0) {
        const name = pick(missing);
        const add = (tab: Vault): void => tab.addAccount(byName[name].address, byName[name].privateKey, Date.now());
        const afterwards = { ...told, accounts: [...told.accounts, name] };
        choices.push([`add ${name}`, afterwards, async () => { add(here); await here.flush(); }]);
        choices.push([`elsewhere add ${name}`, afterwards, () => elsewhere(add)]);
      }
      if (!isOnly) {
        choices.push([`remove ${chosen}`, { ...told, accounts: without(told.accounts), separateAccounts: without(told.separateAccounts) },
          async () => {
            const remove = (tab: Vault): void => tab.removeAccount(byName[chosen].address);
            if (!knows(chosen)) return elsewhere(remove);
            remove(here);
            await here.flush();
          }]);
      }
      return pick(choices);
    }

    /** The first write of this step after which localStorage says what it says at its end. */
    const sinceWhen = (first: number): number => {
      const says = (at: number) => [SESSIONS, VAULT_KEY].map((key) => storage.moments[at].local.get(key)).join();
      let at = storage.now;
      while (at > first && says(at - 1) === says(at)) at--;
      return at;
    };

    for (let step = 0; step < 16; step++) {
      const [what, afterwards, run] = choose();
      log.push(what);
      const first = storage.now;
      if (what === "off") beforeOff = told;
      await run();
      if (!vault) plain.push([sinceWhen(first), afterwards]);
      const isKilled = chance(0.45);
      const at = isKilled && chance(0.5) ? first + below(storage.now - first + 1) : storage.now;
      const isDone = at === storage.now;
      if (chance(vault ? 0.15 : 0.4)) {
        log.push("a day");
        time += DAY;
        // A browser without a PIN has only localStorage, as ever: then that is written within a day.
        if (isDone && (chance(0.5) || (!isApp && !vault))) written = storage.now;
        else log.push("without room for localStorage");
      }
      if (!isKilled) {
        told = afterwards;
        if (!isApp && chance(0.15)) {
          const then = below(storage.now + 2) - 1;
          log.push(then < 0 ? "the browser throws the database away" : `the database is again as at ${then}`);
          storage.loseJournal(then);
          written = storage.now;
        }
        if (!vault && chance(0.7)) {
          log.push("the page starts again");
          await new VaultDisk(storage, storage.journal).recover();
          expect(storage.getItem(VAULT_KEY), log.join(" | ")).toBeNull();
        }
        continue;
      }

      // Killed, perhaps again while the next start is putting things right.
      const late = written + below(at - written + 1);
      log.push(`killed at ${at} of ${storage.now}, localStorage as at ${late}`);
      let next = storage.killed(at, late);
      const { state, entries } = storage.moments[at].journal ?? {};
      // Not if the browser has lost what came after it.
      const isOld = Number(next.getItem(VAULT_TURN_KEY)) > Number(entries?.get(VAULT_TURN_KEY));
      const isInJournal = !isOld && (state?.kind === "on" || !!state?.plain);
      if (getsNewFiles && chance(0.6)) {
        log.push("new files");
        next = new TestStorage([], storage.moments[at].journal, isApp);
      } else if (!isApp && late === at && chance(0.4)) {
        const then = below(at + 2) - 1;
        log.push(then < 0 ? "without the database" : `with the database as at ${then}`);
        next = new TestStorage(next.map, then < 0 ? null : storage.moments[then].journal);
      }
      getsNewFiles = false;
      for (;;) {
        await next.disk.recover();
        if (!chance(0.3)) break;
        const again = below(next.now + 1);
        const lateAgain = below(again + 1);
        log.push(`and again at ${again} of ${next.now}, localStorage as at ${lateAgain}`);
        next = next.killed(again, lateAgain);
      }
      storage = next;
      written = 0;
      const found = await look(storage);
      const { isGivenUp } = storage.disk;
      const context = `seed ${seed}: ${log.join(" | ")}`;
      // What is only in localStorage, without a PIN, can lose its last changes as it always could.
      const inLocal = { ...plain.filter(([since]) => since <= late).at(-1)![1], main: null };
      const before = told.main || isInJournal ? told : inLocal;
      const possible = isGivenUp ? [beforeOff!]
        : isDone && (isInJournal || vault) ? [afterwards]
        : isDone ? [inLocal]
        : [before, afterwards];
      expect(possible.map(view), context).toContain(found);
      expect(isGivenUp && isApp, context).toBe(false);
      told = possible.find((state) => view(state) === found)!;
      vault = null;
      if (told.main) vault = await settle(await open(storage, told.main), storage, isGivenUp);
      if (!vault) {
        told = { main: null, separate: null, accounts: told.accounts, separateAccounts: [] };
      } else {
        expect([...storage.map.keys()].filter(isPlainSecret), context).toEqual([]);
        if (isApp && storage.disk.isRenewalWanted) {
          await storage.disk.saveSnapshot();
          getsNewFiles = true;
        }
      }
      plain = [[0, told]];
      expect(await look(storage), context).toBe(view(told));
    }
    return log;
  }

  it("loses no key and undoes nothing it has confirmed", async () => {
    const logs: string[][] = [];
    for (let seed = 1; seed <= RUNS; seed++) logs.push(await live(seed));
    // It has really been through all of it.
    const all = logs.flat().join("\n");
    const parts = ["set ", "change to", " for ", "no separate", "\nadd ", "elsewhere add ", "remove ", "off", "plain add", "plain remove",
      "a day", "without room", "the page starts again", "killed", "and again",
      ...(isApp ? ["new files"] : ["without the", "throws the database away", "with the database as at", "the database is again"])];
    for (const part of parts) expect(all.split(part).length, part).toBeGreaterThan(20);
  }, 60_000);
});
