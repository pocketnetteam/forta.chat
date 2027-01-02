// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed } from "vue";
import { currentVault, touchVault } from "@/shared/lib/vault";
import {
  ANNA,
  MAIN_PIN,
  SEPARATE_PIN,
  WORK,
  opened,
  reopenWith,
  seedAccounts,
  seedUnderSeparatePin,
  seedWithPin,
} from "@/test-utils/locked-app";
import {
  bindHiddenChats,
  changeHiddenFolder,
  hiddenFolderSettings,
  hiddenListsOf,
  hideChats,
  isAbsentChat,
  isFolderCode,
  isHiddenChat,
  isLikeCode,
  mayOpenChat,
  onlyHiddenChats,
  setHiddenFolderOpen,
  setHiddenFolderOpener,
  unhideChats,
  withoutHiddenChats,
} from "..";

const KEY = `forta-chat:hidden-chats:${WORK.address}`;
const ROOMS = ["!a:s", "!b:s", "!c:s"].map((id) => ({ id }));
const seen = () => withoutHiddenChats(ROOMS).map((room) => room.id);
const hiddenOnes = () => onlyHiddenChats(ROOMS).map((room) => room.id);

beforeEach(() => {
  seedAccounts();
  bindHiddenChats(WORK.address);
});
afterEach(() => {
  setHiddenFolderOpen(false);
  setHiddenFolderOpener(null);
  bindHiddenChats(null);
});

describe("hidden chats", () => {
  it("leave the list, together or one by one, and come back", () => {
    expect(withoutHiddenChats(ROOMS)).toBe(ROOMS); // nothing hidden, nothing copied
    hideChats(["!a:s", "!c:s"]);
    expect([seen(), hiddenOnes()]).toEqual([["!b:s"], ["!a:s", "!c:s"]]);
    unhideChats(["!a:s"]);
    expect([seen(), hiddenOnes()]).toEqual([["!a:s", "!b:s"], ["!c:s"]]);
    unhideChats(["!c:s"]);
    expect(localStorage.getItem(KEY)).toBeNull(); // no trace that there ever were any
  });

  it("are those of one account, also after a restart", () => {
    hideChats(["!a:s"]);
    bindHiddenChats(ANNA.address);
    expect(isHiddenChat("!a:s")).toBe(false);
    bindHiddenChats(WORK.address);
    expect(isHiddenChat("!a:s")).toBe(true);
    expect([...hiddenListsOf(WORK.address).hidden]).toEqual(["!a:s"]);
    bindHiddenChats(null);
    expect(isHiddenChat("!a:s")).toBe(false);
  });

  it("tell whoever shows a list, and nobody else", () => {
    const names = vi.fn(() => withoutHiddenChats(ROOMS).length);
    const list = computed(names);
    expect(list.value).toBe(3);
    hideChats(["!a:s"]);
    expect(list.value).toBe(2);
    hideChats(["!a:s"]); // is hidden already
    expect(hiddenOnes()).toEqual(["!a:s"]);
  });

  it("follow another tab", () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, main: { chats: ["!b:s"] }, account: { chats: [] } }));
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(hiddenOnes()).toEqual(["!b:s"]);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(hiddenOnes()).toEqual([]);
  });

  it("take damaged entries for none", () => {
    for (const raw of ["{", "5", "null", '{"main":7}', '{"main":{"chats":"!a:s","code":5}}', '{"main":{"chats":[1,null]}}']) {
      localStorage.setItem(KEY, raw);
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
      expect([seen().length, hiddenFolderSettings.value.code], raw).toEqual([3, null]);
    }
  });
});

describe("with a PIN", () => {
  beforeEach(async () => {
    await seedWithPin({ separate: true });
    bindHiddenChats(WORK.address);
  });

  it("the list is encrypted and there after the next start", async () => {
    hideChats(["!a:s"]);
    await reopenWith(MAIN_PIN);
    expect(isHiddenChat("!a:s")).toBe(true);
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/!a:s|hidden-chats/);
  });

  it("what the main PIN hides does not exist under the separate one, which has a list of its own", async () => {
    hideChats(["!a:s"]);
    changeHiddenFolder({ code: "*main" });
    await reopenWith(SEPARATE_PIN);
    expect([seen(), hiddenOnes()]).toEqual([["!b:s", "!c:s"], []]);
    expect([isHiddenChat("!a:s"), isAbsentChat("!a:s")]).toEqual([false, true]);
    expect(hiddenFolderSettings.value).toEqual({ code: null, notifications: "hidden" });
    expect(isFolderCode("*main")).toBe(false);

    hideChats(["!b:s", "!a:s"]);
    expect([seen(), hiddenOnes()]).toEqual([["!c:s"], ["!b:s"]]); // hiding it does not bring it to light
    unhideChats(["!a:s"]);
    expect(isAbsentChat("!a:s")).toBe(true);

    await reopenWith(MAIN_PIN);
    expect(hiddenOnes()).toEqual(["!a:s", "!b:s"]);
    expect(hiddenFolderSettings.value.code).toBe("*main");
    unhideChats(["!a:s", "!b:s"]);
    await reopenWith(SEPARATE_PIN);
    expect(seen()).toEqual(["!a:s", "!b:s", "!c:s"]);
  });

  it("another tab is heard of when the vault was read again", async () => {
    const other = await opened(MAIN_PIN);
    other.set(WORK.address, KEY, JSON.stringify({ v: 1, main: { chats: ["!c:s"] } }));
    await other.flush();
    await currentVault()!.refresh();
    touchVault();
    expect(hiddenOnes()).toEqual(["!c:s"]);
  });
});

describe("the folder", () => {
  it("has a code that is told from a search by its first character", () => {
    expect(isFolderCode("*1234")).toBe(false);
    changeHiddenFolder({ code: "*1234" });
    expect(hiddenFolderSettings.value.code).toBe("*1234");
    expect([isFolderCode(" *1234 "), isFolderCode("*123"), isFolderCode("*12345"), isFolderCode("")]).toEqual([
      true, false, false, false,
    ]);
    expect([isLikeCode("*"), isLikeCode("  *anna"), isLikeCode("anna*")]).toEqual([true, true, false]);
    changeHiddenFolder({ code: null, notifications: "none" });
    expect(hiddenFolderSettings.value).toEqual({ code: null, notifications: "none" });
  });

  it("stands before its chats, whoever wants to open one", () => {
    const retry = vi.fn();
    const opener = vi.fn();
    expect(mayOpenChat("!a:s", retry)).toBe(true);
    hideChats(["!a:s"]);
    expect(mayOpenChat("!a:s", retry)).toBe(false); // closed also while nobody can ask
    setHiddenFolderOpener(opener);
    expect(mayOpenChat("!a:s", retry)).toBe(false);
    expect(opener).toHaveBeenCalledExactlyOnceWith(retry);
    expect(mayOpenChat("!b:s", retry)).toBe(true);
    setHiddenFolderOpen(true);
    expect(mayOpenChat("!a:s", retry)).toBe(true);
  });

  it("does not so much as ask for a chat that must not be mentioned", async () => {
    await seedUnderSeparatePin(["!a:s"]);
    const opener = vi.fn();
    setHiddenFolderOpener(opener);
    setHiddenFolderOpen(true);
    expect(mayOpenChat("!a:s", vi.fn())).toBe(false);
    expect(opener).not.toHaveBeenCalled();
  });
});
