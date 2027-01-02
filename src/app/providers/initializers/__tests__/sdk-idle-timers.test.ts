import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

/**
 * The vendored Pocketnet scripts woke the phone 150 times a second for as long
 * as the app ran: an animation queue ticked every 10 ms with nothing in it, and
 * functions.js looked for jQuery, which the chat never loads, every 20 ms. Both
 * files run in a vm sandbox here, with its own clock.
 */
const loadScripts = () => {
  let nextId = 0;
  const intervals = new Map<number, () => void>();
  const frames: Array<() => void> = [];
  const sandbox: Record<string, unknown> = {
    console,
    navigator: { userAgent: "" },
    document: { getElementById: () => null, addEventListener: () => {}, createElement: () => ({ style: {} }) },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (run: () => void) => {
      intervals.set(++nextId, run);
      return nextId;
    },
    clearInterval: (id: number) => intervals.delete(id),
    requestAnimationFrame: (run: () => void) => frames.push(run),
    cancelAnimationFrame: () => {},
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["vendor/underscore-min.js", "functionsfirst.js", "functions.js"]) {
    vm.runInContext(readFileSync(resolve(process.cwd(), "public/js", file), "utf-8"), sandbox, { filename: file });
  }
  const tick = () => {
    for (const run of [...intervals.values()]) run();
    for (const run of frames.splice(0)) run();
  };
  return { intervals, tick, ticker: sandbox.rifticker as { add(run: () => void): number; cancel(index: number): void } };
};

describe("timers of the vendored scripts", () => {
  it("leave the phone alone while there is nothing to do", () => {
    expect(loadScripts().intervals.size).toBe(0);
  });

  it("the animation queue runs what is added, in order, and then stops its timer again", () => {
    const { intervals, tick, ticker } = loadScripts();
    const ran: string[] = [];

    ticker.add(() => ran.push("first"));
    const dropped = ticker.add(() => ran.push("dropped"));
    ticker.add(() => {
      ran.push("second");
      ticker.add(() => ran.push("added meanwhile"));
    });
    ticker.cancel(dropped);
    expect(intervals.size).toBe(1);
    tick();
    expect(ran).toEqual(["first", "second", "added meanwhile"]);

    for (let i = 0; i < 600; i++) tick();
    expect(intervals.size).toBe(0);

    const late = vi.fn();
    ticker.add(late);
    tick();
    expect(late).toHaveBeenCalledTimes(1);
  });
});
