// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppLocked } from "@/shared/lib/app-lock";
import type { PushPayload } from "./push-data-plugin";

/** What the page does with pushes while the PIN lock is up. */

const h = vi.hoisted(() => ({
  replaced: vi.fn(async (_content: Record<string, unknown>) => undefined),
  cancelled: vi.fn(async () => undefined),
  whileLocked: "hidden" as "hidden" | "none" | "full",
}));

vi.mock("@capacitor/push-notifications", () => ({ PushNotifications: {} }));
vi.mock("@/shared/lib/platform", () => ({ isNative: true, isIOS: false }));
vi.mock("@/shared/lib/i18n", () => ({ tRaw: (key: string) => key }));
vi.mock("./push-data-plugin", () => ({
  PushData: { cancelNotification: h.cancelled, replaceNotificationContent: h.replaced },
}));
vi.mock("@/shared/lib/app-lock/lock-settings", () => ({
  readLockSettings: () => ({ autoLockMinutes: 1, lockedNotifications: h.whileLocked }),
}));

import { pushService } from "./push-service";

const ring = vi.fn();
const service = pushService as unknown as {
  handlePushFromNative(data: PushPayload): void;
  replaceNotification(roomId: string, eventId: string, result: { senderName: string; body: string }): Promise<void>;
};
const say = () => service.replaceNotification("!a:s", "$1", { senderName: "Anna", body: "See you at 10" });
const call = (id: string) =>
  service.handlePushFromNative({ room_id: "!a:s", msg_type: "m.call.invite", call_id: id, sender_display_name: "Anna" });

beforeEach(() => {
  vi.clearAllMocks();
  h.whileLocked = "hidden";
  pushService.setCallHandler(ring);
  pushService.setActiveRoomGetter(() => "!a:s");
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});
afterEach(() => setAppLocked(false));

describe("pushes while the app is locked", () => {
  it("a decrypted message replaces the native notification only when its content may be shown", async () => {
    setAppLocked(true);
    await say();
    h.whileLocked = "none";
    await say();
    expect(h.replaced).not.toHaveBeenCalled();
    h.whileLocked = "full";
    await say();
    expect(h.replaced).toHaveBeenCalledWith(expect.objectContaining({ title: "Anna", body: "See you at 10" }));
    h.whileLocked = "hidden";
    setAppLocked(false);
    await say();
    expect(h.replaced).toHaveBeenCalledTimes(2);
  });

  it("a call rings, without the name of the caller", () => {
    setAppLocked(true);
    call("c1");
    setAppLocked(false);
    call("c2");
    expect(ring.mock.calls.map(([info]) => [info.callId, info.callerName, info.roomId])).toEqual([
      ["c1", "titleBar.appName", "!a:s"],
      ["c2", "Anna", "!a:s"],
    ]);
  });

  it("the chat that is open behind the lock is not being looked at: its notification stays", () => {
    const message: PushPayload = { room_id: "!a:s", msg_type: "m.room.message" };
    setAppLocked(true);
    service.handlePushFromNative(message);
    expect(h.cancelled).not.toHaveBeenCalled();
    setAppLocked(false);
    service.handlePushFromNative(message);
    expect(h.cancelled).toHaveBeenCalledWith({ roomId: "!a:s" });
  });
});
