import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppLocked } from "@/shared/lib/app-lock";

const h = vi.hoisted(() => ({ whileLocked: "hidden" }));
vi.mock("@/shared/lib/app-lock/lock-settings", () => ({
  readLockSettings: () => ({ autoLockMinutes: 1, lockedNotifications: h.whileLocked }),
}));

import { chatPrivacy, nameToShow } from "../chat-privacy";

beforeEach(() => { h.whileLocked = "hidden"; });
afterEach(() => setAppLocked(false));

describe("chatPrivacy", () => {
  it("everything may be said while the app is open, whatever is chosen for the lock", () => {
    for (h.whileLocked of ["hidden", "none", "full"]) expect(chatPrivacy("!a:s")).toBe("full");
  });

  it("behind the lock it is what the user has chosen", () => {
    setAppLocked(true);
    for (h.whileLocked of ["hidden", "none", "full"]) expect(chatPrivacy("!a:s")).toBe(h.whileLocked);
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
