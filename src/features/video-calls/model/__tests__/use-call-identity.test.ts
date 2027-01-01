// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { CallStatus, useCallStore } from "@/entities/call";
import { setAppLocked } from "@/shared/lib/app-lock";
import { useCallIdentity } from "../use-call-identity";

vi.mock("@/shared/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const seen = (): unknown[] => {
  const { name, address, isAnonymous } = useCallIdentity();
  return [name.value, address.value, isAnonymous.value];
};

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => setAppLocked(false));

describe("who a call is with", () => {
  it("is told while the app is open, not on the lock screen, and again once it is unlocked", () => {
    expect(seen()).toEqual(["", "", false]);
    useCallStore().setActiveCall({
      callId: "c", roomId: "!a:s", peerId: "@a:s", peerAddress: "PAddress", peerName: "Anna",
      type: "voice", direction: "incoming", status: CallStatus.incoming, startedAt: null, endedAt: null,
    });
    expect(seen()).toEqual(["Anna", "PAddress", false]);
    setAppLocked(true);
    expect(seen()).toEqual(["titleBar.appName", "", true]);
    setAppLocked(false);
    expect(seen()).toEqual(["Anna", "PAddress", false]);
  });
});
