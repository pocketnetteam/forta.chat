// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppLocked } from "@/shared/lib/app-lock";

const h = vi.hoisted(() => ({ whileLocked: "hidden" }));
vi.mock("@/shared/lib/app-lock/lock-settings", () => ({
  readLockSettings: () => ({ autoLockMinutes: 1, lockedNotifications: h.whileLocked }),
}));

import { bindHiddenChats, changeHiddenFolder, hideChats, setHiddenFolderOpen } from "@/shared/lib/hidden-chats";
import { ANNA, seedAccounts, seedUnderSeparatePin } from "@/test-utils/locked-app";
import { chatPrivacy, nameToShow } from "../chat-privacy";

beforeEach(() => { h.whileLocked = "hidden"; });
afterEach(() => {
  setAppLocked(false);
  setHiddenFolderOpen(false);
  bindHiddenChats(null);
});

describe("chatPrivacy", () => {
  it("everything may be said while the app is open, whatever is chosen for the lock", () => {
    for (h.whileLocked of ["hidden", "none", "full"]) expect(chatPrivacy("!a:s")).toBe("full");
  });

  it("behind the lock it is what the user has chosen", () => {
    setAppLocked(true);
    for (h.whileLocked of ["hidden", "none", "full"]) expect(chatPrivacy("!a:s")).toBe(h.whileLocked);
  });
});

describe("a hidden chat", () => {
  beforeEach(() => {
    seedAccounts();
    bindHiddenChats(ANNA.address);
    hideChats(["!a:s"]);
  });

  it("says that there is a message and no more, or nothing, also while the folder is open", () => {
    for (const open of [false, true]) {
      setHiddenFolderOpen(open);
      expect([chatPrivacy("!a:s"), chatPrivacy("!b:s"), nameToShow("!a:s", "Anna")]).toEqual(["hidden", "full", "Forta Chat"]);
    }
    changeHiddenFolder({ notifications: "none" });
    expect(chatPrivacy("!a:s")).toBe("none");
  });

  it("never says more behind the lock than another chat does", () => {
    setAppLocked(true);
    const seen = [];
    for (h.whileLocked of ["full", "hidden", "none"]) seen.push(chatPrivacy("!a:s"));
    expect(seen).toEqual(["hidden", "hidden", "none"]);
  });

  it("says nothing at all under a PIN for which it does not exist", async () => {
    await seedUnderSeparatePin(["!a:s"]);
    h.whileLocked = "full";
    expect([chatPrivacy("!a:s"), chatPrivacy("!b:s")]).toEqual(["none", "full"]);
  });
});

describe("nameToShow", () => {
  it("gives a caller's name to those who may see it, and the name of the app to the others", () => {
    expect(nameToShow("!a:s", "Anna")).toBe("Anna");
    setAppLocked(true);
    expect(nameToShow("!a:s", "Anna")).toBe("Forta Chat");
    h.whileLocked = "none"; // a call rings all the same, without a name
    expect(nameToShow("!a:s", "Anna")).toBe("Forta Chat");
    h.whileLocked = "full";
    expect(nameToShow("!a:s", "Anna")).toBe("Anna");
  });
});
