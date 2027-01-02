import { beforeEach, describe, expect, it } from "vitest";
import { PinAttempts, delayAfter, parseAttempts, type AttemptState, type AttemptStore } from "../attempts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A phone: its clock only runs forward and starts again when it restarts. */
class Phone implements AttemptStore {
  now = 5000;
  boot = 1;
  disk: AttemptState | null = null;
  clock = async () => ({ now: this.now, boot: this.boot });
  read = async () => this.disk;
  write = async (state: AttemptState | null) => { this.disk = state && { ...state }; };
}

let phone: Phone;
let attempts: PinAttempts;

const wrong = async (times = 1) => {
  for (let i = 0; i < times; i++) await attempts.begin();
};
const right = async () => (await attempts.begin()).passed();

beforeEach(() => {
  phone = new Phone();
  attempts = new PinAttempts(phone);
});

describe("delays after wrong PINs", () => {
  it("start with the fifth wrong entry and grow up to an hour", async () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 50].map((n) => delayAfter(n) / SECOND)).toEqual([
      0, 0, 0, 0, 30, 60, 300, 900, 1800, 3600, 3600, 3600,
    ]);
    await wrong(4);
    expect(await attempts.wait()).toBe(0);
    await wrong();
    expect(await attempts.wait()).toBe(30 * SECOND);
    phone.now += 12 * SECOND;
    expect(await attempts.wait()).toBe(18 * SECOND);
    phone.now += 18 * SECOND;
    expect(await attempts.wait()).toBe(0);
  });

  it("survive a restart of the app, and start over with a restart of the phone or a clock turned back", async () => {
    await wrong(5);
    phone.now += 29 * SECOND;
    attempts = new PinAttempts(phone);
    expect(await attempts.wait()).toBe(SECOND);

    phone.boot++;
    phone.now = 100;
    expect(await attempts.wait()).toBe(30 * SECOND);
    phone.now += 10 * SECOND;
    expect(await attempts.wait()).toBe(20 * SECOND);

    phone.now = 50; // before the last wrong entry
    expect(await attempts.wait()).toBe(30 * SECOND);
  });

  it("count an entry whose check never finished", async () => {
    await wrong(4);
    await attempts.begin(); // the app is killed here
    attempts = new PinAttempts(phone);
    expect(await attempts.wait()).toBe(30 * SECOND);
  });

  it("are not reset by a right PIN, which itself costs nothing", async () => {
    await right();
    expect(phone.disk).toBeNull();
    await wrong(4);
    await right();
    await right();
    expect(await attempts.wait()).toBe(0);
    await wrong();
    expect(await attempts.wait()).toBe(30 * SECOND);
    // Once the delay is over, a right PIN opens without starting it again.
    phone.now += 30 * SECOND;
    await right();
    expect(await attempts.wait()).toBe(0);
  });

  it("forgive one wrong entry every hour", async () => {
    await wrong(4);
    phone.now += 121 * MINUTE;
    await wrong(2);
    expect(await attempts.wait()).toBe(0);
    await wrong();
    expect(await attempts.wait()).toBe(30 * SECOND);
    phone.now += 24 * 60 * MINUTE;
    await wrong(4);
    expect(await attempts.wait()).toBe(0);
  });

  it("allow ten guesses in the first hour and then one an hour to somebody who never stops", async () => {
    let guesses = 0;
    const end = phone.now + 24 * 60 * MINUTE;
    for (;;) {
      phone.now += await attempts.wait();
      if (phone.now >= end) break;
      await right(); // the PIN of the guesser, in between
      await wrong();
      guesses++;
    }
    expect(guesses).toBe(10 + 23);
  });
});

describe("the stored counter", () => {
  it("is ignored when it is not one", () => {
    for (const raw of [null, "", "{", "5", "[]", '{"fails":"9","at":1,"boot":1}', '{"fails":0,"at":1,"boot":1}']) {
      expect(parseAttempts(raw), String(raw)).toBeNull();
    }
    expect(parseAttempts('{"fails":3,"at":7,"boot":2,"x":1}')).toEqual({ fails: 3, at: 7, boot: 2 });
  });
});
