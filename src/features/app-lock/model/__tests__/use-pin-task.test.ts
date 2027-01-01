// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import type { PinChange } from "../pin-manager";

const h = vi.hoisted(() => ({ scope: "main" as "main" | "account" }));
vi.mock("@/shared/lib/i18n", () => ({
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key) }),
}));
vi.mock("@/shared/lib/vault", () => ({ currentVault: () => ({ scope: h.scope }) }));
const manager = vi.hoisted(() => ({
  setFirstPin: vi.fn(),
  checkPin: vi.fn(),
  changePin: vi.fn(),
  setAccountPin: vi.fn(),
  removeAccountPin: vi.fn(),
  turnPinOff: vi.fn(),
}));
vi.mock("../pin-manager", () => manager);

import { usePinTask, type PinTask } from "../use-pin-task";

const PIN = "314159";
const NEXT = "602214";
const done: PinChange = { kind: "done" };
let scope: EffectScope;
const onDone = vi.fn();
const begin = (task: PinTask) => scope.run(() => usePinTask(task, onDone))!;

beforeEach(() => {
  h.scope = "main";
  vi.clearAllMocks();
  for (const fn of Object.values(manager)) fn.mockResolvedValue(done);
  scope = effectScope();
});
afterEach(() => scope.stop());

describe("setting the first PIN", () => {
  it("comes after the check of the saved keys, takes the PIN twice and changes nothing before that", async () => {
    const task = begin("set");
    expect(task.step.value).toBe("keys");
    task.keysConfirmed();
    expect(await task.submit(PIN)).toEqual({ isWrong: false });
    expect(task.step.value).toBe("repeat");
    expect(manager.setFirstPin).not.toHaveBeenCalled();
    await task.submit(PIN);
    expect(manager.setFirstPin).toHaveBeenCalledExactlyOnceWith(PIN);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("refuses a PIN that is easy to guess or too short, and starts again when the two differ", async () => {
    const task = begin("set");
    task.keysConfirmed();
    for (const [pin, message] of [["123456", "pin.tooSimple"], ["31415", "pin.tooShort"]]) {
      expect(await task.submit(pin)).toEqual({ isWrong: true });
      expect([task.step.value, task.error.value]).toEqual(["new", message]);
    }
    await task.submit(PIN);
    expect(await task.submit(NEXT)).toEqual({ isWrong: true });
    expect([task.step.value, task.error.value]).toEqual(["new", "pin.mismatch"]);
    // The first of the two is forgotten.
    await task.submit(NEXT);
    await task.submit(NEXT);
    expect(manager.setFirstPin).toHaveBeenCalledExactlyOnceWith(NEXT);
  });

  it("says so when it failed, keeps nothing of the error for the log, and can be tried again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    manager.setFirstPin.mockRejectedValueOnce(new Error(`secret ${PIN}`));
    const task = begin("set");
    task.keysConfirmed();
    await task.submit(PIN);
    await task.submit(PIN);
    expect([task.error.value, task.isBusy.value, onDone.mock.calls.length]).toEqual(["pin.failed", false, 0]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PIN);
    await task.submit(PIN);
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("changing it", () => {
  it("asks for the current PIN first and passes both on", async () => {
    manager.checkPin.mockResolvedValueOnce({ kind: "wrong", waitMs: 0 });
    const task = begin("change");
    expect(await task.submit("999999")).toEqual({ isWrong: true });
    expect([task.step.value, task.error.value]).toEqual(["current", "pin.wrong"]);
    await task.submit(PIN);
    expect(task.step.value).toBe("new");
    await task.submit(NEXT);
    await task.submit(NEXT);
    expect(manager.changePin).toHaveBeenCalledExactlyOnceWith(PIN, NEXT);
  });

  it("shows how long to wait after too many wrong ones", async () => {
    manager.checkPin.mockResolvedValueOnce({ kind: "wrong", waitMs: 30_000 });
    const task = begin("change");
    await task.submit("999999");
    expect([task.isWaiting.value, task.error.value]).toEqual([true, 'pin.wait {"time":"0:30"}']);
  });

  it("a PIN that belongs to something else is refused; under the separate PIN without saying why", async () => {
    for (const [vaultScope, message] of [["main", "pin.mustDiffer"], ["account", "pin.taken"]] as const) {
      h.scope = vaultScope;
      manager.changePin.mockResolvedValueOnce({ kind: "taken" });
      const task = begin("change");
      for (const pin of [PIN, NEXT]) await task.submit(pin);
      expect(await task.submit(NEXT)).toEqual({ isWrong: true });
      expect([task.step.value, task.error.value]).toEqual(["new", message]);
    }
  });
});

describe("a separate PIN", () => {
  it("is for the chosen account, after the main PIN, and must differ from it", async () => {
    const task = begin("account");
    expect(task.step.value).toBe("account");
    task.chooseAccount("PWork");
    expect(task.step.value).toBe("current");
    await task.submit(PIN);
    expect(await task.submit(PIN)).toEqual({ isWrong: true });
    expect([task.step.value, task.error.value]).toEqual(["new", "pin.mustDiffer"]);
    await task.submit(NEXT);
    await task.submit(NEXT);
    expect(manager.setAccountPin).toHaveBeenCalledExactlyOnceWith(PIN, "PWork", NEXT);
  });

  it("goes, like the PIN itself, with nothing but the main PIN", async () => {
    await begin("account-off").submit(PIN);
    await begin("off").submit(PIN);
    expect([manager.removeAccountPin.mock.calls, manager.turnPinOff.mock.calls]).toEqual([[[PIN]], [[PIN]]]);
    expect(manager.checkPin).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(2);
  });
});

it("a second entry while the first is being checked is ignored", async () => {
  let answer!: (change: PinChange) => void;
  manager.checkPin.mockReturnValueOnce(new Promise<PinChange>((resolve) => { answer = resolve; }));
  const task = begin("change");
  const first = task.submit(PIN);
  expect(await task.submit(NEXT)).toEqual({ isWrong: false });
  answer(done);
  await first;
  expect(manager.checkPin).toHaveBeenCalledOnce();
  expect(task.step.value).toBe("new");
});
