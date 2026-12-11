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
  // 03:10 EDT on the spring-forward day: 02:00 does not exist, so the last real completed
  // local hour is 01:00 EST and an outage during 01:00 is evaluated rather than skipped.
  const afterGap = run({
    now: Date.parse("2026-03-08T07:10:00Z"),
    timezone: "America/New_York",
    history: () => 50,
    observed: () => 0,
  });
  expect(afterGap.window.label).toBe("2026-03-08 01:00:00");
  expect(afterGap.result.state).toBe("drop");
  // An explicitly requested nonexistent DST gap hour is still skipped.
  const nonexistent = detectAnomaly({
    window: { granularity: "hour", label: "2026-03-08 02:00:00", date: "2026-03-08", hour: 2 },
    timezone: "America/New_York",
    values: new Map([["2026-03-08 02:00:00", 0]]),
    labels: ["2026-03-08 02:00:00"],
    direction: "both",
    sensitivity: "medium",
    minBaseline: 10,
  });
  expect(nonexistent.state).toBe("skipped");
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

test("complete outage (observed = 0) is a drop even when margin >= expected", () => {
  // expected = 15 with low sensitivity (z = 5, absolute = 20) yields margin = 20 > expected.
  const outage = run({ history: () => 15, observed: () => 0, sensitivity: "low", minBaseline: 10 });
  expect(outage.result.state).toBe("drop");
  expect(outage.result.low).toBe(1);
  expect(outage.result.observed).toBeLessThan(outage.result.low!);
  // Observed = 1 is not a complete outage and stays within range when raw expected - margin <= 0.
  expect(run({ history: () => 15, observed: () => 1, sensitivity: "low", minBaseline: 10 }).result.state).toBe("normal");
  // Direction = spike still ignores the outage and keeps low = 0 so [low, high] never contradicts normal state.
  const spikeOnlyOutage = run({ history: () => 15, observed: () => 0, sensitivity: "low", minBaseline: 10, direction: "spike" }).result;
  expect(spikeOnlyOutage.state).toBe("normal");
  expect(spikeOnlyOutage.low).toBe(0);
  expect(spikeOnlyOutage.observed).toBeGreaterThanOrEqual(spikeOnlyOutage.low!);
});

test("expected [low, high] integer bounds never contradict spike/drop state", () => {
  // expected = 20, mad = 0, medium hour: spread = sqrt(20) = 4.4721, margin = 17.8885 -> rawHigh = 37.8885, rawLow = 2.1115.
  const atHigh = run({ history: () => 20, observed: () => 37, sensitivity: "medium" }).result;
  expect(atHigh.high).toBe(37);
  expect(atHigh.state).toBe("normal");
  const aboveHigh = run({ history: () => 20, observed: () => 38, sensitivity: "medium" }).result;
  expect(aboveHigh.high).toBe(37);
  expect(aboveHigh.state).toBe("spike");
  expect(aboveHigh.observed).toBeGreaterThan(aboveHigh.high!);

  const atLow = run({ history: () => 20, observed: () => 3, sensitivity: "medium" }).result;
  expect(atLow.low).toBe(3);
  expect(atLow.state).toBe("normal");
  const belowLow = run({ history: () => 20, observed: () => 2, sensitivity: "medium" }).result;
  expect(belowLow.low).toBe(3);
  expect(belowLow.state).toBe("drop");
  expect(belowLow.observed).toBeLessThan(belowLow.low!);
});

test("firstSeen compares full bucket labels, not only the calendar date", () => {
  const window = anomalyWindow(Date.parse("2026-12-10T15:07:00Z"), "UTC", "hour");
  const labels = labelsFor("hour", anomalyHistoryStartDate(window), window.label);
  const values = new Map<string, number>();
  // Traffic begins on 2026-11-19 at 18:00:00 — 4 hours AFTER that day's 14:00:00 slot.
  // Only 2026-11-26 14:00:00 and 2026-12-03 14:00:00 exist after firstSeen (< 3 samples => learning).
  for (const label of labels) {
    if (label < "2026-11-19 18:00:00") continue;
    values.set(label, label === window.label ? 0 : 100);
  }
  const result = detectAnomaly({
    window,
    timezone: "UTC",
    values,
    labels,
    direction: "both",
    sensitivity: "medium",
    minBaseline: 10,
  });
  expect(result.samples).toBe(2);
  expect(result.state).toBe("learning");
});

test("DST: 30-minute shifts (Australia/Lord_Howe) and 26-hour fall-back days (Antarctica/Troll)", () => {
  // Lord Howe springs forward 30m at 02:00 -> 02:30 on 2026-10-04 (half-hour) and falls back 30m on 2026-04-05 (90m).
  expect(localHourOccurrences("2026-10-04", 2, "Australia/Lord_Howe")).toBe(0.5);
  expect(localHourOccurrences("2026-04-05", 1, "Australia/Lord_Howe")).toBe(1.5);
  // 2026-10-04 03:10 LHDT (+11:00) = 2026-10-03T16:10:00Z -> last completed hour is the 30-min 02:00 bucket -> skipped.
  const lordHoweGap = run({
    now: Date.parse("2026-10-03T16:10:00Z"),
    timezone: "Australia/Lord_Howe",
    history: () => 50,
    observed: () => 25,
  });
  expect(lordHoweGap.window.label).toBe("2026-10-04 02:00:00");
  expect(lordHoweGap.result.state).toBe("skipped");
  // Antarctica/Troll falls back 2 hours (UTC+2 -> UTC+0) on 2026-10-25: a 26-hour day.
  // Hour 23 starts 25 hours after local midnight (step 100 of 15-min ticks).
  expect(localHourOccurrences("2026-10-25", 23, "Antarctica/Troll")).toBe(1);
  expect(
    anomalyWindowRange(
      { granularity: "hour", label: "2026-10-25 23:00:00", date: "2026-10-25", hour: 23 },
      "Antarctica/Troll",
    ),
  ).toEqual({
    start: Date.parse("2026-10-25T23:00:00Z"),
    end: Date.parse("2026-10-26T00:00:00Z"),
  });
});
