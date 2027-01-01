import { describe, expect, it } from "vitest";
import { pinInputOf, pinProblem } from "../pin-policy";

describe("PIN rules", () => {
  it.each(["314159", "902817", "correct horse", "пароль-7", "1234567890123"])("accepts %s", (pin) => {
    expect(pinProblem(pin)).toBeNull();
  });

  it.each(["", "12345", "abcde"])("refuses %s as too short", (pin) => {
    expect(pinProblem(pin)).toBe("too-short");
  });

  it.each(["123456", "654321", "000000", "121212", "112211", "123123", "abcdef", "777777"])(
    "refuses %s as too simple",
    (pin) => expect(pinProblem(pin)).toBe("too-simple"),
  );

  it("refuses an endless one", () => {
    expect(pinProblem("ab1".repeat(40))).toBe("too-long");
  });

  it("knows which PINs fit the six-digit pad", () => {
    expect(pinInputOf("314159")).toBe("digits6");
    expect(pinInputOf("3141592")).toBe("any");
    expect(pinInputOf("31415a")).toBe("any");
    // Digits of other scripts are not on the pad.
    expect(pinInputOf("٣١٤١٥٩")).toBe("any");
  });
});
