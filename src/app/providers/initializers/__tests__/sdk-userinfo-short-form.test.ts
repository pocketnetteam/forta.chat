import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

/**
 * The vendored Pocketnet SDK (public/js/lib/client/sdk.js) must request
 * `getuserprofile` in the short form ([addresses, "1"]) for the logged-in
 * account too. The full form only adds subscribes / subscribers / blocking /
 * content lists the chat never reads, and they grow with the account's
 * audience. `light` keeps selecting the cache store (userInfoFull vs
 * userInfoLight). sdk.js runs in a vm sandbox, as in sdk-userinfo-cache.test.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let PSDKCtor: any;

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sandbox: any = {};
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.console = console;
  sandbox.performance = performance;
  sandbox.setInterval = setInterval;
  sandbox.clearInterval = clearInterval;
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(resolve(process.cwd(), "public/js/vendor/underscore-min.js"), "utf-8"), sandbox);
  vm.runInContext("globalThis.group = _.groupBy", sandbox);
  // cleanData helpers from the separately vendored functions.js — identity is enough here.
  const identity = (v: unknown) => v;
  sandbox.clearStringXss = identity;
  sandbox.checkIfAllowedImageApply = identity;
  sandbox.trydecode = identity;
  sandbox.ResoursesDB = class {
    getdb() {
      return Promise.resolve();
    }
  };
  sandbox.pUserInfo = class {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _import(v: any) {
      Object.assign(this, v);
    }
  };
  vm.runInContext(readFileSync(resolve(process.cwd(), "public/js/lib/client/sdk.js"), "utf-8"), sandbox);
  PSDKCtor = sandbox.pSDK;
});

const ADDR = "PPbNqCweFnTePQyXWR21B9jXWCiDJa2yYu";

const COMPLETE_K = Array.from({ length: 12 }, (_, i) => `pub${i}`).join(",");

const createSdk = () => {
  const rpc = vi.fn().mockResolvedValue([{ address: ADDR, name: "Tech_support", k: COMPLETE_K, a: "about", s: "", l: "ru" }]);
  const instance = new PSDKCtor({
    app: {},
    api: { rpc },
    actions: { on: vi.fn(), getAccounts: vi.fn(() => []), getCurrentAccount: vi.fn(() => null) },
  });
  instance.db = { set: vi.fn().mockResolvedValue(undefined), get: vi.fn().mockResolvedValue(null) };
  return { instance, rpc };
};

describe("sdk.js userInfo.load — getuserprofile short form", () => {
  it("requests the short form for the logged-in account (light=false)", async () => {
    const { instance, rpc } = createSdk();
    await instance.userInfo.load([ADDR], false, true);
    expect(rpc).toHaveBeenCalledWith("getuserprofile", [[ADDR], "1"]);
  });

  it("still caches the logged-in account in userInfoFull", async () => {
    const { instance } = createSdk();
    await instance.userInfo.load([ADDR], false, true);
    expect(instance.db.set).toHaveBeenCalledWith("userInfoFull", expect.any(Number), ADDR, expect.anything());
    expect(instance.userInfo.get(ADDR)).toMatchObject({ address: ADDR, name: "Tech_support" });
  });
});

describe("SDK participant profiles for encryption", () => {
  it("distinguishes a failed lookup from an authoritative missing profile, and retries", async () => {
    const { instance, rpc } = createSdk();
    rpc.mockRejectedValueOnce(new Error("RPC unavailable"));
    await expect(instance.userInfo.load([ADDR], true, true, true)).rejects.toThrow("RPC unavailable");
    rpc.mockResolvedValueOnce([]);
    await expect(instance.userInfo.load([ADDR], true, true, true)).resolves.toEqual({});
    rpc.mockRejectedValueOnce(new Error("RPC unavailable"));
    await expect(instance.userInfo.load([ADDR], true, true)).resolves.toEqual({});
  });

  it.each([null, {}, [null], [{ name: "no-address" }]].map(malformed => ({ malformed })))("rejects malformed replies and retries without a forced refresh", async ({ malformed }) => {
    const { instance, rpc } = createSdk();
    rpc.mockResolvedValueOnce(malformed);
    await expect(instance.userInfo.load([ADDR], true, false, true)).rejects.toThrow();
    await expect(instance.userInfo.load([ADDR], true, false, true)).resolves.toHaveProperty(ADDR);
  });

  it("preserves participant keys when the profile name contains a literal percent sign", async () => {
    const { instance, rpc } = createSdk();
    rpc.mockResolvedValueOnce([{ address: ADDR, id: 2, name: "100%", k: COMPLETE_K }]);
    await expect(instance.userInfo.load([ADDR], true, true, true)).resolves.toMatchObject({
      [ADDR]: { name: "100%", k: COMPLETE_K },
    });
  });

  it("forced light refresh succeeds while a hung full-profile update is still in flight", async () => {
    // update:true on light must not join temp[userInfoFull] from a concurrent
    // full-profile fetch — otherwise Retry fails with the hung request.
    const { instance, rpc } = createSdk();
    const pending = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    rpc.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const legacy = instance.userInfo.load([ADDR], false, true);
    await started.promise;

    rpc.mockResolvedValueOnce([{ address: ADDR, name: "ok", k: COMPLETE_K }]);
    await expect(instance.userInfo.load([ADDR], true, true, true)).resolves.toHaveProperty(ADDR);

    pending.reject(new Error("RPC unavailable"));
    await expect(legacy).resolves.toEqual({});
  });

  it("forced refresh does not join a hung in-flight getuserprofile", async () => {
    // Regression: withTimeout on getusersinfo does not cancel the SDK load;
    // without this, update:true still latched onto temp[] and Retry never
    // escaped a blackholed node.
    const { instance, rpc } = createSdk();
    const hung = Promise.withResolvers<never>();
    const hungStarted = Promise.withResolvers<void>();
    rpc.mockImplementationOnce(() => {
      hungStarted.resolve();
      return hung.promise;
    });
    const first = instance.userInfo.load([ADDR], true, false, true);
    await hungStarted.promise;

    rpc.mockResolvedValueOnce([{ address: ADDR, name: "ok", k: COMPLETE_K }]);
    await expect(instance.userInfo.load([ADDR], true, true, true)).resolves.toHaveProperty(ADDR);

    hung.reject(new Error("still hung"));
    await expect(first).rejects.toThrow();
  });

  it("forced light refresh does not join a hung full-profile in-flight via alternativeGetStorage", async () => {
    // Crypto uses light=true with alternativeGetStorage=userInfoFull. A hung
    // full-profile load must not trap Retry on the light path.
    const { instance, rpc } = createSdk();
    const hung = Promise.withResolvers<never>();
    const hungStarted = Promise.withResolvers<void>();
    rpc.mockImplementationOnce(() => {
      hungStarted.resolve();
      return hung.promise;
    });
    const full = instance.userInfo.load([ADDR], false, false, true);
    await hungStarted.promise;

    rpc.mockResolvedValueOnce([{ address: ADDR, name: "ok", k: COMPLETE_K }]);
    await expect(instance.userInfo.load([ADDR], true, true, true)).resolves.toHaveProperty(ADDR);

    hung.reject(new Error("full still hung"));
    await expect(full).rejects.toThrow();
  });
});
