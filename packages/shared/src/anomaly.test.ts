import { expect, test } from "bun:test";
import {
  anomalyHistoryStartDate,
  anomalySlotLabel,
  anomalyWindow,
  anomalyWindowRange,
  detectAnomaly,
  localHourOccurrences,
  type AnomalyDirection,
  type AnomalyGranularity,
  type AnomalySensitivity,
} from "./anomaly";
import { shiftStatsDate } from "./stats";

const pad = (n: number) => String(n).padStart(2, "0");
/** Naive local labels like the stats API's time_labels, from a start date to an inclusive end label. */
function labelsFor(
  granularity: AnomalyGranularity,
  startDate: string,
  endLabel: string,
) {
  const labels: string[] = [];
  for (let date = startDate; date <= endLabel.slice(0, 10); date = shiftStatsDate(date, 1)) {
    if (granularity === "day") labels.push(date);
    else for (let h = 0; h < 24; h++) labels.push(`${date} ${pad(h)}:00:00`);
  }
  return labels.filter((l) => l <= endLabel);
}
const dow = (label: string) => new Date(label.slice(0, 10) + "T12:00:00Z").getUTCDay();
const hourOf = (label: string) => Number(label.slice(11, 13));
/** Weekday daytime 100/h, nights 10/h, weekends 40/h, with a deterministic wobble of at most 3. */
function seasonal(label: string) {
  const weekend = dow(label) === 0 || dow(label) === 6,
    day = hourOf(label) >= 8 && hourOf(label) < 20;
  const base = weekend ? 40 : day ? 100 : 10;
  const wobble = ((label.charCodeAt(9) * 7 + label.charCodeAt(12) * 3) % 7) - 3;
  return base + wobble;
}
function run(
  options: {
    now?: number;
    timezone?: string;
    granularity?: AnomalyGranularity;
    direction?: AnomalyDirection;
    sensitivity?: AnomalySensitivity;
    minBaseline?: number;
    history?: (label: string) => number;
    /** First date with traffic. */
    from?: string;
    observed?: (expected: number) => number;
    conversions?: boolean;
  } = {},
) {
  const timezone = options.timezone ?? "UTC",
    granularity = options.granularity ?? "hour",
    window = anomalyWindow(
      options.now ?? Date.parse("2026-12-10T15:07:00Z"),
      timezone,
      granularity,
    ),
    all = labelsFor(granularity, anomalyHistoryStartDate(window), window.label);
  const history =
    options.history ??
    ((label: string) =>
      granularity === "hour"
        ? seasonal(label)
        : seasonal(`${label} 12:00:00`) * 24);
  const values = new Map<string, number>();
  for (const label of all) {
    if (options.from && label.slice(0, 10) < options.from) continue;
    if (label === window.label) continue;
    values.set(label, history(label));
  }
  const expected = history(window.label);
  values.set(window.label, options.observed ? options.observed(expected) : expected);
  return {
    window,
    result: detectAnomaly({
      window,
      timezone,
      values,
      labels: all,
      direction: options.direction ?? "both",
      sensitivity: options.sensitivity ?? "medium",
      minBaseline: options.minBaseline ?? 10,
      conversions: options.conversions,
    }),
  };
}

test("the window is the last complete hour or day in the site timezone", () => {
  expect(anomalyWindow(Date.parse("2026-12-10T10:03:00Z"), "UTC", "hour").label).toBe("2026-12-10 08:00:00");
  expect(anomalyWindow(Date.parse("2026-12-10T10:07:00Z"), "UTC", "hour").label).toBe("2026-12-10 09:00:00");
  expect(anomalyWindow(Date.parse("2026-12-10T00:03:00Z"), "UTC", "hour").label).toBe("2026-12-09 22:00:00");
  expect(anomalyWindow(Date.parse("2026-12-10T00:30:00Z"), "UTC", "hour").label).toBe("2026-12-09 23:00:00");
  expect(anomalyWindow(Date.parse("2026-12-10T10:07:00Z"), "UTC", "day").label).toBe("2026-12-09");
  // Asia/Kolkata is UTC+5:30: local 09:00-10:00 ends at 04:30Z.
  expect(anomalyWindow(Date.parse("2026-12-10T04:40:00Z"), "Asia/Kolkata", "hour").label).toBe("2026-12-10 09:00:00");
  const w = anomalyWindow(Date.parse("2026-12-10T04:40:00Z"), "Asia/Kolkata", "hour");
  expect(anomalyWindowRange(w, "Asia/Kolkata")).toEqual({
    start: Date.parse("2026-12-10T03:30:00Z"),
    end: Date.parse("2026-12-10T04:30:00Z"),
  });
});

test("the baseline slot is the same weekday and hour by calendar arithmetic", () => {
  const w = anomalyWindow(Date.parse("2026-03-09T15:07:00Z"), "America/New_York", "hour");
  expect(w.label).toBe("2026-03-09 10:00:00");
  expect(anomalySlotLabel(w, 1)).toBe("2026-03-02 10:00:00");
  expect(anomalySlotLabel(w, 2)).toBe("2026-02-23 10:00:00");
});

test("a window that matches its weekly pattern is normal", () => {
  const { result } = run();
  expect(result.state).toBe("normal");
  expect(result.samples).toBe(5);
  expect(result.expected).toBeGreaterThan(95);
  expect(result.low).toBeLessThan(result.expected!);
  expect(result.high).toBeGreaterThan(result.expected!);
});

test("weekly seasonality: a weekend level is normal on a weekend and a drop on a weekday", () => {
  // 2026-12-12 is a Saturday: 40/h is normal there but would be a drop on Thursday afternoon.
  const saturday = run({ now: Date.parse("2026-12-12T15:07:00Z") });
  expect(saturday.result.state).toBe("normal");
  const thursday = run({ observed: () => 40 });
  expect(thursday.result.state).toBe("drop");
});

test("spike and drop are detected and carry the expected range", () => {
  const spike = run({ observed: (e) => e * 3 });
  expect(spike.result.state).toBe("spike");
  expect(spike.result.observed).toBeGreaterThan(spike.result.high!);
  expect(spike.result.deviation).toBeGreaterThan(150);
  const drop = run({ observed: (e) => e * 0.1 });
  expect(drop.result.state).toBe("drop");
  expect(drop.result.observed).toBeLessThan(drop.result.low!);
  const zero = run({ observed: () => 0 });
  expect(zero.result.state).toBe("drop");
});

test("direction limits which deviations count", () => {
  expect(run({ observed: (e) => e * 3, direction: "drop" }).result.state).toBe("normal");
  expect(run({ observed: (e) => e * 0.1, direction: "spike" }).result.state).toBe("normal");
  expect(run({ observed: (e) => e * 3, direction: "spike" }).result.state).toBe("spike");
  expect(run({ observed: (e) => e * 0.1, direction: "drop" }).result.state).toBe("drop");
});

test("sensitivity presets trade noise for earlier alerts", () => {
  const at = (factor: number, sensitivity: AnomalySensitivity) =>
    run({ observed: (e) => Math.round(e * factor), sensitivity }).result.state;
  // +45% clears medium and high, not low.
  expect(at(1.45, "low")).toBe("normal");
  expect(at(1.45, "medium")).toBe("spike");
  expect(at(1.45, "high")).toBe("spike");
  // +33% clears only high.
  expect(at(1.33, "low")).toBe("normal");
  expect(at(1.33, "medium")).toBe("normal");
  expect(at(1.33, "high")).toBe("spike");
  // +10% is noise at every preset.
  for (const s of ["low", "medium", "high"] as const) expect(at(1.1, s)).toBe("normal");
});

test("short history is learning, not an alert", () => {
  // Traffic only began 15 days ago: the same weekday exists twice, below the three-sample minimum.
  const { result } = run({ from: "2026-11-25", observed: () => 0 });
  expect(result.state).toBe("learning");
  expect(result.samples).toBeLessThan(3);
  // A site with no traffic at all has nothing to learn from.
  expect(run({ history: () => 0 }).result.state).toBe("learning");
});

test("a sparse site is skipped instead of alerting on noise", () => {
  const { result } = run({ history: () => 2, observed: () => 40 });
  expect(result.state).toBe("low_volume");
  expect(result.expected).toBe(2);
  // Lowering the minimum baseline judges it.
  expect(run({ history: () => 2, observed: () => 40, minBaseline: 1 }).result.state).toBe("spike");
});

test("an earlier outage week does not poison the baseline (median/MAD)", () => {
  const outage = (label: string) =>
    label.slice(0, 10) >= "2026-11-30" && label.slice(0, 10) <= "2026-12-04" ? 0 : seasonal(label);
  expect(run({ history: outage, observed: () => 0 }).result.state).toBe("drop");
  expect(run({ history: outage }).result.state).toBe("normal");
});

test("daily windows compare the same weekday", () => {
  const normal = run({ granularity: "day" });
  expect(normal.window.label).toBe("2026-12-09");
  expect(normal.result.state).toBe("normal");
  expect(normal.result.weeks).toBe(8);
  expect(normal.result.samples).toBe(8);
  expect(run({ granularity: "day", observed: (e) => e * 2.5 }).result.state).toBe("spike");
  expect(run({ granularity: "day", observed: (e) => e * 0.2 }).result.state).toBe("drop");
});

test("goal conversions use lower count floors than traffic", () => {
  // Expected 2 per hour: +6 is below the traffic count floor of 10 but above the conversion floor.
  const input = { history: () => 2, observed: () => 8, minBaseline: 1 };
  expect(run(input).result.state).toBe("normal");
  expect(run({ ...input, conversions: true }).result.state).toBe("spike");
});

test("DST: a spring-forward week keeps the same local hour of the week", () => {
  // 2026-03-08 is the US spring-forward day. Window: Monday 2026-03-09 10:00 New York time.
  const now = Date.parse("2026-03-09T15:07:00Z");
  const flat = (label: string) => (dow(label) >= 1 && dow(label) <= 5 && hourOf(label) >= 8 ? 80 : 20);
  const normal = run({ now, timezone: "America/New_York", history: flat });
  expect(normal.window.label).toBe("2026-03-09 10:00:00");
  expect(normal.result.state).toBe("normal");
  expect(normal.result.samples).toBe(5);
  expect(run({ now, timezone: "America/New_York", history: flat, observed: () => 10 }).result.state).toBe("drop");
});

test("DST: nonexistent and repeated local hours are never judged or used as baseline", () => {
  expect(localHourOccurrences("2026-03-08", 2, "America/New_York")).toBe(0);
  expect(localHourOccurrences("2026-03-08", 3, "America/New_York")).toBe(1);
  expect(localHourOccurrences("2026-11-01", 1, "America/New_York")).toBe(2);
  expect(localHourOccurrences("2026-11-02", 1, "America/New_York")).toBe(1);
  // 03:10 EDT on the gap day: the last complete local hour is 02:00, which does not exist.
  const gap = run({
    now: Date.parse("2026-03-08T07:10:00Z"),
    timezone: "America/New_York",
    history: () => 50,
    observed: () => 0,
  });
  expect(gap.window.label).toBe("2026-03-08 02:00:00");
  expect(gap.result.state).toBe("skipped");
  // The repeated hour itself (2026-11-01 01:00) merges two hours into one bucket.
  const repeated = run({
    now: Date.parse("2026-11-01T07:07:00Z"),
    timezone: "America/New_York",
    history: () => 50,
    observed: () => 100,
  });
  expect(repeated.window.label).toBe("2026-11-01 01:00:00");
  expect(repeated.result.state).toBe("skipped");
  // A week later that slot is dropped from the baseline instead of trusted: 4 of 5 weeks remain.
  const after = run({
    now: Date.parse("2026-11-08T07:07:00Z"),
    timezone: "America/New_York",
    history: (l) => (l.startsWith("2026-11-01") ? 100 : 50),
  });
  expect(after.window.label).toBe("2026-11-08 01:00:00");
  expect(after.result.state).toBe("normal");
  expect(after.result.samples).toBe(4);
});
