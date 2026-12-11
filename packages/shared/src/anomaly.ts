import { shiftStatsDate, statsDayStart } from "./stats";

/**
 * Traffic anomaly detection for notification rules.
 *
 * The most recent complete window (an hour or a day in the site timezone) is compared with the
 * same slot (same hour of the week or same day of the week) over the previous weeks. The expected
 * value is the median of those slots and the spread is a robust MAD estimate with Poisson, relative
 * and absolute floors. Everything here is pure so it can be tested with synthetic series.
 */
export const anomalyGranularities = ["hour", "day"] as const;
export const anomalyDirections = ["both", "spike", "drop"] as const;
export const anomalySensitivities = ["low", "medium", "high"] as const;
export type AnomalyGranularity = (typeof anomalyGranularities)[number];
export type AnomalyDirection = (typeof anomalyDirections)[number];
export type AnomalySensitivity = (typeof anomalySensitivities)[number];
export type AnomalyState =
  | "learning"
  | "low_volume"
  | "skipped"
  | "normal"
  | "spike"
  | "drop";

/** Weeks of same-slot history: 5 hourly weeks stay within one 1000-row query, 8 daily weeks are cheap. */
export const anomalyBaselineWeeks: Record<AnomalyGranularity, number> = {
  hour: 5,
  day: 8,
};
/** Same-slot samples required before judging. Below this the rule is "learning". */
export const anomalyMinSamples = 3;
/** Ingest settles within this lag; a bucket that ended later is not complete yet. */
export const anomalyLagMs = 300000;
const MAD_TO_SIGMA = 1.4826;

type Preset = { z: number; relative: number; absolute: number };
/**
 * A deviation must exceed all three: z robust standard deviations, a relative share of the
 * expected value and an absolute count. Conversions are rarer than traffic, so their count floor is lower.
 */
export const anomalyPresets: Record<
  AnomalySensitivity,
  Record<"traffic" | "conversions", Record<AnomalyGranularity, Preset>>
> = {
  low: {
    traffic: {
      hour: { z: 5, relative: 0.5, absolute: 20 },
      day: { z: 5, relative: 0.5, absolute: 60 },
    },
    conversions: {
      hour: { z: 5, relative: 0.5, absolute: 5 },
      day: { z: 5, relative: 0.5, absolute: 10 },
    },
  },
  medium: {
    traffic: {
      hour: { z: 4, relative: 0.35, absolute: 10 },
      day: { z: 4, relative: 0.35, absolute: 30 },
    },
    conversions: {
      hour: { z: 4, relative: 0.35, absolute: 3 },
      day: { z: 4, relative: 0.35, absolute: 5 },
    },
  },
  high: {
    traffic: {
      hour: { z: 3, relative: 0.25, absolute: 5 },
      day: { z: 3, relative: 0.25, absolute: 15 },
    },
    conversions: {
      hour: { z: 3, relative: 0.25, absolute: 2 },
      day: { z: 3, relative: 0.25, absolute: 3 },
    },
  },
};

export type AnomalyWindow = {
  granularity: AnomalyGranularity;
  /** Local label of the window as the stats API labels buckets. */
  label: string;
  /** Local calendar date of the window start. */
  date: string;
  /** Local hour (0-23); 0 for daily windows. */
  hour: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(at: number, timezone: string) {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, format);
  }
  const parts = format.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
export const anomalyLabel = (
  granularity: AnomalyGranularity,
  date: string,
  hour: number,
) => (granularity === "hour" ? `${date} ${pad(hour)}:00:00` : date);

/** The latest complete window at `at`, in the site timezone. */
export function anomalyWindow(
  at: number,
  timezone: string,
  granularity: AnomalyGranularity,
  lagMs = anomalyLagMs,
): AnomalyWindow {
  const now = wall(at - lagMs, timezone);
  if (granularity === "day") {
    const date = shiftStatsDate(now.date, -1);
    return { granularity, label: date, date, hour: 0 };
  }
  const date = now.hour === 0 ? shiftStatsDate(now.date, -1) : now.date,
    hour = (now.hour + 23) % 24;
  return { granularity, label: anomalyLabel("hour", date, hour), date, hour };
}

/**
 * How many times a local hour happens on that date: 0 in a spring-forward gap, 2 on the repeated
 * fall-back hour, otherwise 1. Hour buckets are local, so only a hour that happens once is comparable.
 */
export function localHourOccurrences(date: string, hour: number, timezone: string) {
  const midnight = statsDayStart(date, timezone);
  let steps = 0;
  for (let step = 0; step < 100; step++) {
    const local = wall(midnight + step * 900000, timezone);
    if (local.date === date && local.hour === hour) steps++;
  }
  return Math.round(steps / 4);
}

/** The window as UTC instants [start, end). A repeated DST hour is reported as its first occurrence. */
export function anomalyWindowRange(window: AnomalyWindow, timezone: string) {
  if (window.granularity === "day")
    return {
      start: statsDayStart(window.date, timezone),
      end: statsDayStart(shiftStatsDate(window.date, 1), timezone),
    };
  const midnight = statsDayStart(window.date, timezone);
  for (let step = 0; step < 100; step++) {
    const at = midnight + step * 900000,
      local = wall(at, timezone);
    if (local.date === window.date && local.hour === window.hour)
      return { start: at, end: at + 3600000 };
  }
  // The local hour does not exist (DST gap).
  return { start: midnight + window.hour * 3600000, end: midnight + (window.hour + 1) * 3600000 };
}

/** Same slot, `weeks` earlier, by calendar arithmetic so DST never shifts the hour of the week. */
export function anomalySlotLabel(window: AnomalyWindow, weeksBack: number) {
  return anomalyLabel(
    window.granularity,
    shiftStatsDate(window.date, -7 * weeksBack),
    window.hour,
  );
}

/** First local date the baseline query must cover. */
export function anomalyHistoryStartDate(window: AnomalyWindow) {
  return shiftStatsDate(
    window.date,
    -7 * anomalyBaselineWeeks[window.granularity] - 1,
  );
}

export type AnomalyInput = {
  window: AnomalyWindow;
  /** Non-empty buckets by local label. Missing labels in `labels` count as zero. */
  values: ReadonlyMap<string, number>;
  /** Every bucket label of the queried range (what the stats API reports as time_labels). */
  labels: readonly string[];
  direction: AnomalyDirection;
  sensitivity: AnomalySensitivity;
  /** Site timezone: hours that do not happen exactly once locally (DST) are never judged or used as baseline. */
  timezone: string;
  /** Smallest expected value worth judging (quiet sites are skipped). */
  minBaseline: number;
  /** True when the metric is goal conversions rather than traffic. */
  conversions?: boolean;
};
export type AnomalyResult = {
  state: AnomalyState;
  observed: number | null;
  expected: number | null;
  /** Expected range (inclusive), rounded outward. */
  low: number | null;
  high: number | null;
  /** (observed - expected) / expected, in percent; null with a zero expectation. */
  deviation: number | null;
  /** Same-slot weeks actually used. */
  samples: number;
  weeks: number;
};

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b),
    mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function detectAnomaly(input: AnomalyInput): AnomalyResult {
  const { window, values, direction } = input,
    weeks = anomalyBaselineWeeks[window.granularity],
    empty = {
      observed: null,
      expected: null,
      low: null,
      high: null,
      deviation: null,
      samples: 0,
      weeks,
    };
  const labels = new Set(input.labels);
  // A bucket that does not exist locally (a DST gap) cannot be judged.
  const comparable = (date: string, hour: number) =>
    window.granularity === "day" ||
    localHourOccurrences(date, hour, input.timezone) === 1;
  if (!labels.has(window.label) || !comparable(window.date, window.hour))
    return { ...empty, state: "skipped" };
  const observed = values.get(window.label) ?? 0;
  // A slot before the site's first recorded traffic carries no information.
  let firstSeen: string | null = null;
  for (const [label, value] of values)
    if (value > 0 && (firstSeen === null || label < firstSeen)) firstSeen = label;
  const baseline: number[] = [];
  if (firstSeen)
    for (let k = 1; k <= weeks; k++) {
      const label = anomalySlotLabel(window, k);
      if (
        !labels.has(label) ||
        label.slice(0, 10) < firstSeen.slice(0, 10) ||
        !comparable(label.slice(0, 10), window.hour)
      )
        continue;
      baseline.push(values.get(label) ?? 0);
    }
  const base = { ...empty, observed, samples: baseline.length };
  if (baseline.length < anomalyMinSamples) return { ...base, state: "learning" };
  const expected = median(baseline),
    mad = median(baseline.map((v) => Math.abs(v - expected)));
  if (expected < Math.max(1, input.minBaseline))
    return { ...base, expected, state: "low_volume" };
  const preset =
    anomalyPresets[input.sensitivity][input.conversions ? "conversions" : "traffic"][
      window.granularity
    ];
  const spread = Math.max(
    MAD_TO_SIGMA * mad,
    Math.sqrt(expected),
    0.1 * expected,
    1,
  );
  const margin = Math.max(
    preset.z * spread,
    preset.relative * expected,
    preset.absolute,
  );
  const low = Math.max(0, expected - margin),
    high = expected + margin;
  const state: AnomalyState =
    observed > high && direction !== "drop"
      ? "spike"
      : observed < low && direction !== "spike"
        ? "drop"
        : "normal";
  return {
    ...base,
    expected,
    low: Math.floor(low),
    high: Math.ceil(high),
    deviation: ((observed - expected) / expected) * 100,
    state,
  };
}
