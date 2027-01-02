// @vitest-environment happy-dom
/**
 * Tests for date/time formatting utilities.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { formatDate, formatDuration, formatRelativeTime, formatTime } from "./format";

const LOCALE_KEY = "forta-chat:locale";

describe("formatDate", () => {
  beforeEach(() => {
    localStorage.removeItem(LOCALE_KEY);
  });
  afterEach(() => {
    localStorage.removeItem(LOCALE_KEY);
  });

  it("returns 'Today' for today's date", () => {
    expect(formatDate(new Date())).toBe("Today");
  });

  it("returns 'Yesterday' for yesterday", () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    expect(formatDate(yesterday)).toBe("Yesterday");
  });

  it("returns formatted date for older dates", () => {
    const old = new Date("2023-06-15");
    const result = formatDate(old);
    // Should contain month and day (not "Today" or "Yesterday")
    expect(result).not.toBe("Today");
    expect(result).not.toBe("Yesterday");
    expect(result.length).toBeGreaterThan(0);
  });

  it("returns 'Сегодня' in russian locale for today", () => {
    localStorage.setItem(LOCALE_KEY, JSON.stringify("ru"));
    expect(formatDate(new Date())).toBe("Сегодня");
  });

  it("returns 'Вчера' in russian locale for yesterday", () => {
    localStorage.setItem(LOCALE_KEY, JSON.stringify("ru"));
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    expect(formatDate(yesterday)).toBe("Вчера");
  });
});

describe("formatRelativeTime", () => {
  beforeEach(() => {
    localStorage.removeItem(LOCALE_KEY);
  });
  afterEach(() => {
    localStorage.removeItem(LOCALE_KEY);
  });

  it("returns 'Yesterday' in english for yesterday", () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    expect(formatRelativeTime(yesterday)).toBe("Yesterday");
  });

  it("returns 'Вчера' in russian locale for yesterday", () => {
    localStorage.setItem(LOCALE_KEY, JSON.stringify("ru"));
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    expect(formatRelativeTime(yesterday)).toBe("Вчера");
  });
});

describe("formatDuration", () => {
  it("formats 0 seconds", () => {
    expect(formatDuration(0)).toBe("0:00");
  });

  it("formats seconds less than a minute", () => {
    expect(formatDuration(45)).toBe("0:45");
  });

  it("formats exact minutes", () => {
    expect(formatDuration(120)).toBe("2:00");
  });

  it("formats minutes and seconds", () => {
    expect(formatDuration(90)).toBe("1:30");
  });

  it("pads single-digit seconds", () => {
    expect(formatDuration(61)).toBe("1:01");
  });
});

describe("the formatters that are kept", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each(["Europe/Berlin", "Australia/Adelaide", "America/New_York", "Pacific/Apia"])("say what the browser says in %s", (zone) => {
    vi.stubEnv("TZ", zone); // the phone is in another time zone now
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
    // Winter, summer, both sides of a clock change and of midnight.
    for (const iso of ["2026-01-05T23:45:00Z", "2026-07-05T00:15:00Z", "2026-03-29T00:59:00Z", "2026-03-29T01:01:00Z", "2020-02-29T11:59:59Z"]) {
      const date = new Date(iso);
      expect(formatTime(date)).toBe(date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
      for (const locale of ["ru", "en"]) {
        const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
        expect(formatDate(date, locale)).toBe(date.toLocaleDateString(locale, { day: "numeric", month: "short", year }));
      }
    }
  });

  it("name the day of a message of this week", () => {
    const date = new Date();
    date.setDate(date.getDate() - 3);
    expect(formatRelativeTime(date, "ru")).toBe(date.toLocaleDateString("ru", { weekday: "short" }));
  });

  it("are built once for all messages", () => {
    formatTime(new Date());
    const build = vi.spyOn(Intl, "DateTimeFormat");
    for (let i = 0; i < 50; i++) formatTime(new Date(1_790_000_000_000 + i * 60_000));
    expect(build).not.toHaveBeenCalled();
  });

  it("do not fail for a date that is none", () => {
    expect(formatTime(new Date(NaN))).toBe(new Date(NaN).toLocaleTimeString());
  });
});
