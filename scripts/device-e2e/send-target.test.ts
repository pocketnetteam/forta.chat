import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { check, readTarget, targetMatches } from "./send-target.mjs";

const env = {
  ANDROID_SERIAL: "emulator-5554", FORTA_QA_ACCOUNT: "A".repeat(34),
  FORTA_QA_ROOM: "!room:example.org", FORTA_QA_PACKAGE: "com.forta.chat.qa292",
};

describe("device send preflight", () => {
  it.each(Object.keys(env))("requires explicit %s", (key) => {
    expect(() => readTarget({ ...env, [key]: "" })).toThrow();
  });
  it("rejects a package command and the default production package", () => {
    for (const pkg of ["com.forta.chat", "com.forta.chat.qa;cmd"]) {
      expect(() => readTarget({ ...env, FORTA_QA_PACKAGE: pkg })).toThrow();
    }
  });
  it("rejects switches of account, room or local session and active calls", () => {
    const target = readTarget(env);
    const state = {
      account: target.account, session: target.account, room: target.room,
      displayedRoom: target.room, live: false,
    };
    expect(targetMatches(target, state)).toBe(true);
    for (const key of ["account", "session", "room", "displayedRoom", "live"]) {
      expect(targetMatches(target, { ...state, [key]: "different" })).toBe(false);
    }
  });

  it("rechecks the target and the draft in the same turn as a send click", () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const qa = readTarget(env);
      const chat = { activeRoomId: qa.room, activeRoom: { id: qa.room } };
      const stores = new Map<string, unknown>([
        ["auth", { address: qa.account }], ["chat", chat], ["call", { hasLiveCall: false }],
      ]);
      const editor = { offsetParent: {}, value: "QA" };
      const button = { offsetParent: {}, click: vi.fn() };
      const page = {
        location: { hostname: "localhost" },
        localStorage: { getItem: () => JSON.stringify(qa.account) },
        document: {
          querySelector: () => ({ __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } } }),
          querySelectorAll: (s: string) => s.startsWith("textarea") ? [editor] : [button],
        },
      };
      const cdp = { evalJs: (expr: string) => runInNewContext(expr, page) };
      expect(check(cdp)).toBe(true);
      chat.activeRoomId = "!other:example.org";
      expect(() => check(cdp, "send", "QA")).toThrow("Unexpected QA target");
      chat.activeRoomId = qa.room;
      expect(() => check(cdp, "send", "different")).toThrow("Composer changed");
      expect(button.click).not.toHaveBeenCalled();
      expect(check(cdp, "send", "QA")).toBe(true);
      expect(button.click).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
