import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ isLossy: false }));
vi.mock("../vault-format", async (original) => {
  const real = await original<typeof import("../vault-format")>();
  const sealRecord: typeof real.sealRecord = (stored, values) => real.sealRecord(stored, h.isLossy ? new Map() : values);
  return { ...real, sealRecord };
});

import { noDeviceKey, type DeviceKey } from "../device-key";
import { VaultCheckError, absorbLeftovers, createVault, discardVault, dissolveVault } from "../migration";
import { Vault } from "../vault";
import { VAULT_DATA_PREFIX, VAULT_KEY, VAULT_PREFIX } from "../vault-keys";
import { MAIN_PIN, SEPARATE_PIN, TEST_ITERATIONS, TestDeviceKey, TestStorage, stubLocks, testAccount } from "./test-storage";

const A = testAccount(1);
const B = testAccount(2);
const C = testAccount(3);
const DRAFT = "bastyon-chat:draft:!roomA:server";

/** An app with two accounts, as versions without a PIN leave it. */
const plainEntries = (): Array<[string, string]> => [
  ["forta-chat:sessions", JSON.stringify([
    { ...A, addedAt: 1, accessToken: "syt_tokenA", homeserverUrl: "https://hs", syncToken: "s1" },
    { ...B, addedAt: 2 },
  ])],
  ["forta-chat:activeAccount", JSON.stringify(A.address)],
  [`matrix_session:${A.address}`, JSON.stringify({ accessToken: "syt_cachedA" })],
  [`matrix_session:${B.address}`, JSON.stringify({ accessToken: "syt_cachedB" })],
  [`forta-chat-self-profile:${A.address}`, JSON.stringify({ name: "Alisa Secret" })],
  [DRAFT, "a draft nobody should read"],
  ["bastyon-chat:offline-queue", JSON.stringify([{ id: "1", content: "queued words" }])],
  ["accessToken", "syt_legacy"],
  ["forta-chat:locale", "ru"],
];
const legacyToken = ([key]: [string, string]): boolean => key === "accessToken";

const SECRET_WORDS = [
  A.privateKey, B.privateKey, "syt_tokenA", "syt_cachedA", "syt_cachedB", "syt_legacy",
  "Alisa Secret", "a draft nobody should read", "queued words",
];

const setup = (storage: TestStorage, devices: DeviceKey[] = [noDeviceKey]): Promise<Vault> =>
  createVault({ pin: MAIN_PIN, disk: storage.disk, devices, iterations: TEST_ITERATIONS }, () => undefined);

async function open(storage: TestStorage, pin = MAIN_PIN, device: DeviceKey = noDeviceKey): Promise<Vault> {
  const vault = new Vault(storage.disk, () => device);
  expect((await vault.unlock(pin)).ok).toBe(true);
  await vault.flush();
  return vault;
}

const keysOf = (vault: Vault): string[] => vault.accounts().map((a) => a.privateKey);
const plainKeys = (storage: TestStorage): string[] =>
  (JSON.parse(storage.getItem("forta-chat:sessions") ?? "[]") as Array<{ privateKey: string }>).map((s) => s.privateKey);

beforeEach(stubLocks);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("setting the first PIN", () => {
  it("leaves no secret readable and loses none", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    for (const word of SECRET_WORDS) expect(storage.dump()).not.toContain(word);
    expect(storage.getItem("forta-chat:sessions")).toBeNull();
    expect(storage.getItem("forta-chat:locale")).toBe("ru");

    const reopened = await open(await storage.nextStart());
    for (const opened of [vault, reopened]) {
      expect(opened.accounts().map((a) => [a.address, a.privateKey])).toEqual([
        [A.address, A.privateKey], [B.address, B.privateKey],
      ]);
      expect(opened.active()).toBe(A.address);
      expect(JSON.parse(opened.get(A.address, "session")!)).toEqual({
        accessToken: "syt_tokenA", homeserverUrl: "https://hs", syncToken: "s1",
      });
      expect(opened.get(B.address, `matrix_session:${B.address}`)).toContain("syt_cachedB");
      expect(opened.get(A.address, DRAFT)).toBe("a draft nobody should read");
    }
  });

  it("writes nothing plain to the database, at no time: it would stay readable in its files", async () => {
    const storage = new TestStorage(plainEntries());
    await dissolveVault(await setup(storage), storage.disk, () => undefined);
    for (const { journal } of storage.moments) {
      const written = JSON.stringify([...(journal?.entries ?? []), ...(journal?.snapshot ?? [])]);
      for (const word of [...SECRET_WORDS, A.address]) expect(written).not.toContain(word);
    }
  });

  it("keeps a draft of an unknown room without an account, and takes in the oldest format", async () => {
    const storage = new TestStorage([
      ["forta-chat:auth", JSON.stringify(B)],
      ...plainEntries().map(([k, v]): [string, string] => (k === "forta-chat:sessions" ? [k, JSON.stringify([A])] : [k, v])),
    ]);
    const vault = await createVault(
      { pin: MAIN_PIN, disk: storage.disk, devices: [noDeviceKey], iterations: TEST_ITERATIONS, roomOwner: () => null },
      () => undefined,
    );
    expect([null, A.address, B.address].map((owner) => vault.get(owner, DRAFT))).toEqual(["a draft nobody should read", null, null]);
    expect(keysOf(vault).sort()).toEqual([A.privateKey, B.privateKey]);
    expect(storage.getItem("forta-chat:auth")).toBeNull();
  });

  it("is, after a kill at any write, either finished or as if it had never begun", async () => {
    const storage = new TestStorage(plainEntries());
    await setup(storage);
    for (let at = 0; at <= storage.now; at++) {
      for (let written = 0; written <= at; written++) {
        const when = `killed after write ${at}, localStorage as after ${written}`;
        const next = await storage.nextStart(at, written);
        if (next.getItem(VAULT_KEY) === null) {
          expect(next.dump(), when).toBe(new TestStorage(plainEntries()).dump());
          continue;
        }
        const vault = await open(next);
        await absorbLeftovers(vault, next.disk);
        for (const word of SECRET_WORDS) expect(next.dump(), when).not.toContain(word);
        const again = await open(await next.nextStart());
        expect(keysOf(again), when).toEqual([A.privateKey, B.privateKey]);
        expect([null, A.address].map((owner) => again.get(owner, DRAFT)), when).toEqual([null, "a draft nobody should read"]);
      }
    }
  });

  it("changes nothing when the disk is full before the vault counts", async () => {
    const before = new TestStorage(plainEntries()).dump();
    const whole = new TestStorage(plainEntries());
    let counted = 0;
    await createVault({ pin: MAIN_PIN, disk: whole.disk, devices: [noDeviceKey], iterations: TEST_ITERATIONS },
      () => { counted = whole.writes; });
    expect(counted).toBeGreaterThan(3); // the database, two records, the vault, its mark
    for (const isLasting of [false, true]) {
      for (let step = 1; step <= counted; step++) {
        const storage = new TestStorage(plainEntries());
        if (isLasting) storage.fullFrom = step; else storage.fullAt = step;
        const when = `full ${isLasting ? "from" : "at"} write ${step}`;
        await expect(setup(storage), when).rejects.toThrow("full");
        expect([...storage.map], when).toEqual([...new TestStorage(plainEntries()).map]);
        storage.fullFrom = Infinity;
        const next = await storage.nextStart();
        // A disk that takes the vault but not its removal keeps it: then the PIN is on.
        if (isLasting && next.getItem(VAULT_KEY) !== null) expect(keysOf(await open(next)), when).toHaveLength(2);
        else expect(next.dump(), when).toBe(before);
      }
    }
  });

  it("does without the hardware key when that key fails its check", async () => {
    const broken: DeviceKey = {
      binding: "android-keystore",
      create: async () => ({ id: "bad", rounds: 1 }),
      // A key that answers differently every time would lock the user out.
      derive: async (_id, challenge) => challenge.map(() => Math.floor(Math.random() * 256)) as Uint8Array<ArrayBuffer>,
      keepOnly: async () => undefined,
    };
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage, [broken, noDeviceKey]);
    expect(vault.deviceKey).toBe("");
    expect(JSON.parse(storage.getItem(VAULT_KEY)!).kdf.device).toBe("none");
    expect(keysOf(await open(await storage.nextStart()))).toEqual([A.privateKey, B.privateKey]);
  });

  it("refuses, with everything as before, when no vault can be made", async () => {
    const storage = new TestStorage(plainEntries());
    const before = storage.dump();
    const broken: DeviceKey = { ...noDeviceKey, create: async () => { throw new Error("no"); } };
    await expect(setup(storage, [broken])).rejects.toThrow("no");
    expect(storage.dump()).toBe(before);
  });

  it("refuses a new vault that opens but holds less than went in", async () => {
    const storage = new TestStorage(plainEntries());
    const before = storage.dump();
    h.isLossy = true;
    await expect(setup(storage)).rejects.toThrow(VaultCheckError);
    h.isLossy = false;
    expect([storage.dump(), storage.writes]).toEqual([before, 0]);
  });

  it("takes the vault back when it does not open from where it was written", async () => {
    const storage = new TestStorage(plainEntries());
    const before = storage.dump();
    const read = vi.spyOn(storage.disk, "getItem");
    const real = read.getMockImplementation() ?? ((key: string) => storage.getItem(key));
    read.mockImplementation((key) => (key === VAULT_KEY ? "{}" : real(key)));
    await expect(setup(storage)).rejects.toThrow(VaultCheckError);
    read.mockRestore();
    expect(storage.dump()).toBe(before);
    expect((await storage.nextStart()).dump()).toBe(before);
  });
});

describe("removing the PIN", () => {
  it("brings every secret back to where it was", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    const gone = vi.fn();
    await dissolveVault(vault, storage.disk, gone);
    expect(gone).toHaveBeenCalledOnce();
    const now = [...storage.map].filter(([key]) => !key.startsWith(VAULT_PREFIX));
    expect(Object.fromEntries(now)).toEqual(Object.fromEntries(plainEntries().filter((entry) => !legacyToken(entry))));
  });

  it("leaves nothing of the vault but its mark, and an encrypted copy for a day", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    await dissolveVault(vault, storage.disk, () => undefined);
    const next = await storage.nextStart();
    const isLeft = [`${VAULT_PREFIX}-turn`, `${VAULT_PREFIX}-mark`];
    expect([...next.map.keys()].filter((key) => key.startsWith(VAULT_PREFIX))).toEqual(isLeft);
    expect(next.journal.content?.entries.size).toBeGreaterThan(0);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60_000);
    const later = await next.nextStart();
    expect([[...later.map.keys()].filter((key) => key.startsWith(VAULT_PREFIX)), later.journal.content]).toEqual([isLeft, null]);
    expect(plainKeys(later)).toEqual([A.privateKey, B.privateKey]);
  });

  it("is, after a kill at any write, either finished or finished by the next PIN entry", async () => {
    const start = new TestStorage(plainEntries());
    await setup(start);
    const storage = await start.nextStart();
    const vault = await open(storage);
    const first = storage.now;
    await dissolveVault(vault, storage.disk, () => undefined);
    for (let at = first; at <= storage.now; at++) {
      for (let written = first; written <= at; written++) {
        const when = `killed after write ${at} of ${storage.now}, localStorage as after ${written}`;
        const next = await storage.nextStart(at, written);
        const plain = next.getItem(VAULT_KEY) === null;
        if (plain) expect(plainKeys(next), when).toEqual([A.privateKey, B.privateKey]);
        else {
          // Protected again until then, never a mix of both.
          for (const word of SECRET_WORDS) expect(next.dump(), when).not.toContain(word);
          expect(keysOf(await open(next)), when).toEqual([A.privateKey, B.privateKey]);
        }
        if (!plain) expect([...next.map.keys()].some((key) => key.startsWith(VAULT_DATA_PREFIX)), when).toBe(true);
      }
    }
  });

  it("keeps the vault when the disk is full, whichever write it is", async () => {
    const start = new TestStorage(plainEntries());
    await setup(start);
    const whole = await start.nextStart();
    const opened = await open(whole);
    const first = whole.writes;
    let counted = 0;
    const setItem = whole.setItem.bind(whole);
    vi.spyOn(whole, "setItem").mockImplementation((key, value) => { setItem(key, value); counted = whole.writes - first; });
    await dissolveVault(opened, whole.disk, () => undefined);
    expect(counted).toBeGreaterThan(5); // the plain copies, the database, the mark
    for (let step = 1; step <= counted; step++) {
      const storage = await start.nextStart();
      const vault = await open(storage);
      const renewal = `${VAULT_PREFIX}-renewal`;
      storage.map.delete(renewal); // long done
      const before = new Map(storage.map);
      storage.fullAt = storage.writes + step;
      await expect(dissolveVault(vault, storage.disk, () => undefined), `full at write ${step}`).rejects.toThrow("full");
      expect(new Map([...storage.map].filter(([key]) => key !== renewal)), `full at write ${step}`)
        .toEqual(before);
      // From the third write on plain copies were there for a moment: the files may show them.
      expect(storage.getItem(renewal)).toBe(step > 2 ? "wanted" : null);
      const next = await storage.nextStart();
      expect([keysOf(await open(next)), next.disk.isGivenUp], `full at write ${step}`).toEqual([[A.privateKey, B.privateKey], false]);
    }
  });

  it("does not begin when the keys are not at hand", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    vault.veil();
    await expect(dissolveVault(vault, storage.disk, () => undefined)).rejects.toThrow(VaultCheckError);
    await vault.unlock(MAIN_PIN);
    await vault.setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    const separate = await open(await storage.nextStart(), SEPARATE_PIN);
    await expect(dissolveVault(separate, storage.disk, () => undefined)).rejects.toThrow(VaultCheckError);
    expect(keysOf(await open(await storage.nextStart()))).toEqual([A.privateKey, B.privateKey]);
  });

  it("gives back what is stored, not what this tab remembers of it", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    const other = await open(storage);
    other.addAccount(C.address, C.privateKey, 9);
    other.removeAccount(B.address);
    other.set(A.address, DRAFT, "written over there");
    await other.flush();
    vault.set(A.address, "bastyon-chat:offline-queue", "[]"); // not saved yet
    await dissolveVault(vault, storage.disk, () => undefined);
    expect(plainKeys(storage)).toEqual([A.privateKey, C.privateKey]);
    expect([storage.getItem(DRAFT), storage.getItem("bastyon-chat:offline-queue")]).toEqual(["written over there", "[]"]);
  });

  it("goes with the last account, but not with the last one that this tab knows", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    const other = await open(storage);
    other.addAccount(C.address, C.privateKey, 9);
    await other.flush();
    const gone = vi.fn();
    expect(await discardVault(vault, storage.disk, gone)).toBe(false);
    for (const { address } of [A, B]) vault.removeAccount(address);
    expect(await discardVault(vault, storage.disk, gone)).toBe(false);
    expect(gone).not.toHaveBeenCalled();
    expect(keysOf(await open(await storage.nextStart()))).toEqual([C.privateKey]);

    vault.removeAccount(C.address); // it knows of it now
    expect(await discardVault(vault, storage.disk, gone)).toBe(true);
    expect(gone).toHaveBeenCalledOnce();
    expect((await storage.nextStart()).getItem(VAULT_KEY)).toBeNull();
  });

  it("does not go when the disk is full: what is left of the account stays closed", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    for (const { address } of [A, B]) vault.removeAccount(address);
    await vault.flush();
    storage.fullFrom = storage.writes + 1;
    await expect(discardVault(vault, storage.disk, () => undefined)).rejects.toThrow("full");
    expect(storage.getItem(VAULT_KEY)).not.toBeNull();
  });

  it("lets the open account keep its draft when two accounts have one for the same room", async () => {
    const storage = new TestStorage(plainEntries());
    const vault = await setup(storage);
    vault.set(B.address, DRAFT, "the other account's draft");
    await dissolveVault(vault, storage.disk, () => undefined);
    expect(storage.getItem(DRAFT)).toBe("a draft nobody should read");
  });
});

describe("plain copies found next to a vault", () => {
  const withPlainC = async (): Promise<TestStorage> => {
    const storage = new TestStorage(plainEntries());
    await setup(storage);
    storage.setItem("forta-chat:sessions", JSON.stringify([C]));
    return storage;
  };

  it("takes in an account an older version of the app added, then removes the plain copy", async () => {
    const next = await (await withPlainC()).nextStart();
    const vault = await open(next);
    expect(await absorbLeftovers(vault, next.disk)).toBe(1);
    expect(next.dump()).not.toContain(C.privateKey);
    // It is really in the vault, not only in memory.
    expect(keysOf(await open(await next.nextStart())).sort()).toEqual([A.privateKey, B.privateKey, C.privateKey]);
    expect(await absorbLeftovers(vault, next.disk)).toBe(0);
  });

  it("leaves them alone under the separate PIN, which cannot tell what the vault has", async () => {
    const storage = await withPlainC();
    await (await open(storage)).setSeparatePin(MAIN_PIN, B.address, SEPARATE_PIN);
    const next = await storage.nextStart();
    expect(await absorbLeftovers(await open(next, SEPARATE_PIN), next.disk)).toBe(0);
    expect(plainKeys(next)).toEqual([C.privateKey]);
  });

  it("does not remove a plain key it could not store, and stores it as soon as it can", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const base = await withPlainC();
    for (let offset = 1; offset <= 3; offset++) {
      const storage = await base.nextStart();
      const vault = await open(storage);
      storage.fullFrom = storage.writes + offset; // the database, the record, the ring
      await expect(absorbLeftovers(vault, storage.disk), `full from write ${offset}`).rejects.toThrow("full");
      expect(plainKeys(storage), `full from write ${offset}`).toEqual([C.privateKey]);
      storage.fullFrom = Infinity;
      await vault.flush();
      expect(keysOf(await open(await storage.nextStart())), `full from write ${offset}`).toContain(C.privateKey);
    }
  });

  it("tries at once again when a write has failed for a moment", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = await (await withPlainC()).nextStart();
    const vault = await open(storage);
    storage.fullAt = storage.writes + 1;
    await absorbLeftovers(vault, storage.disk);
    expect(plainKeys(storage)).toEqual([]);
    expect(keysOf(await open(await storage.nextStart()))).toContain(C.privateKey);
  });
});

describe("the hardware key of a vault", () => {
  it("is not needed any more by a vault made later, and stays for a day because a kill can bring the old one back", async () => {
    const device = new TestDeviceKey();
    const storage = new TestStorage(plainEntries());
    await dissolveVault(await setup(storage, [device]), storage.disk, () => undefined);
    const vault = await setup(storage, [device]);
    expect([...device.keys.keys()]).toEqual(["key1", "key2"]);
    await device.keepOnly(vault.deviceKey);
    expect(device.keys.size).toBe(2);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60_000);
    await device.keepOnly(vault.deviceKey);
    expect([...device.keys.keys()]).toEqual(["key2"]);
    expect(keysOf(await open(await storage.nextStart(), MAIN_PIN, device))).toEqual([A.privateKey, B.privateKey]);
  });
});
