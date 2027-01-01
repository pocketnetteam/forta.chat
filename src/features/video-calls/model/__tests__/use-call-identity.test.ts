// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { CallStatus, useCallStore } from "@/entities/call";
import { setAppLocked } from "@/shared/lib/app-lock";
import { bindHiddenChats, hideChats, setHiddenFolderOpen } from "@/shared/lib/hidden-chats";
import { ANNA, seedAccounts } from "@/test-utils/locked-app";
import { useCallIdentity } from "../use-call-identity";

vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const seen = (): unknown[] => {
  const { name, address, isAnonymous } = useCallIdentity();
  return [name.value, address.value, isAnonymous.value];
};

const ring = (): void => useCallStore().setActiveCall({
  callId: "c", roomId: "!a:s", peerId: "@a:s", peerAddress: "PAddress", peerName: "Anna",
  type: "voice", direction: "incoming", status: CallStatus.incoming, startedAt: null, endedAt: null,
});

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  setAppLocked(false);
  setHiddenFolderOpen(false);
  bindHiddenChats(null);
});

describe("who a call is with", () => {
  it("is told while the app is open, not on the lock screen, and again once it is unlocked", () => {
    expect(seen()).toEqual(["", "", false]);
    ring();
    expect(seen()).toEqual(["Anna", "PAddress", false]);
    setAppLocked(true);
    expect(seen()).toEqual(["titleBar.appName", "", true]);
    setAppLocked(false);
    expect(seen()).toEqual(["Anna", "PAddress", false]);
  });

  it("is told in a hidden chat only while the hidden chats are open", () => {
    seedAccounts();
    bindHiddenChats(ANNA.address);
    hideChats(["!a:s"]);
    ring();
    expect(seen()).toEqual(["titleBar.appName", "", true]);
    setHiddenFolderOpen(true);
    expect(seen()).toEqual(["Anna", "PAddress", false]);
    setAppLocked(true); // closes the folder as well, a moment later
    expect(seen()).toEqual(["titleBar.appName", "", true]);
  });
});
