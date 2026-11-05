import { describe, expect, test } from "bun:test";
import { calendarStart, dayMs, resolveRange } from "./time";

const now = Date.UTC(2026, 10, 4, 12, 0);

describe("all preset", () => {
  test("starts at the first event when it is inside the 365-day window", () => {
    const firstEvent = Date.UTC(2026, 0, 10);
    expect(resolveRange({ preset: "all" }, "UTC", now, firstEvent).start).toBe(firstEvent);
  });

  test("is capped at the 365-day window when the first event is older", () => {
    const range = resolveRange({ preset: "all" }, "UTC", now, Date.UTC(2020, 0, 1));
    expect(range.start).toBe(calendarStart(now, 365, "UTC"));
    expect(range.end - range.start).toBeLessThanOrEqual(366 * dayMs);
  });

  test("falls back to the 365-day window without a first event", () => {
    expect(resolveRange({ preset: "all" }, "UTC", now).start).toBe(calendarStart(now, 365, "UTC"));
  });
});

describe("presets match Evumi's periods", () => {
  test.each([
    ["7d", Date.UTC(2026, 9, 28), Date.UTC(2026, 10, 4)],
    ["28d", Date.UTC(2026, 9, 7), Date.UTC(2026, 10, 4)],
    ["month", Date.UTC(2026, 10, 1), now],
    ["12mo", Date.UTC(2025, 11, 1), now],
    ["today", Date.UTC(2026, 10, 4), now],
  ] as const)("%s", (preset, start, end) => {
    const range = resolveRange({ preset }, "UTC", now);
    expect([range.start, range.end]).toEqual([start, end]);
  });
});
