import { expect, test } from "bun:test";
import { calendarStart } from "../../apps/web/src/lib/report-range";
test("recent days include today and use site midnight instead of a rolling UTC window", () => {
	expect(
		new Date(
			calendarStart(Date.parse("2026-10-14T11:00:00Z"), 7, "Asia/Shanghai"),
		).toISOString(),
	).toBe("2026-10-07T16:00:00.000Z");
});
test("calendar start respects daylight saving and fractional offsets", () => {
	expect(
		new Date(
			calendarStart(Date.parse("2026-03-09T16:00:00Z"), 2, "America/New_York"),
		).toISOString(),
	).toBe("2026-03-08T05:00:00.000Z");
	expect(
		new Date(
			calendarStart(Date.parse("2026-10-14T12:00:00Z"), 1, "Asia/Kathmandu"),
		).toISOString(),
	).toBe("2026-10-13T18:15:00.000Z");
});

import {
	reportRange,
	comparisonRange,
	seriesPoints,
	stepPeriod,
	calendarDate,
} from "../../apps/web/src/lib/report-range";
import {
	compactSiteSearch,
	validateSiteSearch,
} from "../../apps/web/src/lib/site-search";
const now = Date.parse("2026-10-14T11:00:00Z");
test("Plausible rolling-day presets exclude today, while Today uses the site timezone", () => {
	const range = reportRange({ period: "28d" }, now, "Asia/Shanghai");
	expect(new Date(range.start).toISOString()).toBe("2026-09-15T16:00:00.000Z");
	expect(new Date(range.end).toISOString()).toBe("2026-10-13T16:00:00.000Z");
	expect(reportRange({ period: "today" }, now, "Asia/Shanghai").end).toBe(now);
	const previous = comparisonRange(
		{ period: "28d", comparison: "previous_period" },
		range,
		"Asia/Shanghai",
	)!;
	expect(previous.end).toBe(range.start);
	expect(new Date(previous.start).toISOString()).toBe(
		"2026-08-18T16:00:00.000Z",
	);
});
test("custom dates include both selected dates and DST days have their real duration", () => {
	const range = reportRange(
		{ period: "custom", from: "2026-03-08", to: "2026-03-08" },
		now,
		"America/New_York",
	);
	expect(range.end - range.start).toBe(23 * 3600000);
	expect(() =>
		reportRange(
			{ period: "custom", from: "2026-02-31", to: "2026-03-03" },
			now,
			"UTC",
		),
	).toThrow();
	expect(
		seriesPoints<{ date: string; count: number }>(
			[],
			range,
			"America/New_York",
			{ count: 0 },
		),
	).toEqual([{ date: "2026-03-08", count: 0 }]);
});

test("hourly chart keys align to local hours in half-hour offset timezones", () => {
	const start = Date.parse("2026-10-14T00:00:00+05:30");
	const keys = seriesPoints<{ date: string; count: number }>([], { start, end: start + 3 * 3600000, interval: "hour" }, "Asia/Kolkata", { count: 0 }).map(p => Number(p.date));
	expect(keys).toEqual([start, start + 3600000, start + 7200000]);
	const rolling = Date.parse("2026-10-14T06:47:00Z");
	expect(seriesPoints<{ date: string; count: number }>([], { start: rolling, end: rolling + 3600000, interval: "hour" }, "Asia/Kolkata", { count: 0 })[0]!.date)
		.toBe(String(Date.parse("2026-10-14T06:30:00Z")));
});

const weekday = (date: string) => new Date(Date.parse(date + "T12:00:00Z")).getUTCDay();

test("stepPeriod steps backward and forward cleanly across presets, months, leap years, and DST without entering the future", () => {
	// Today is 2026-10-14 (UTC)
	expect(stepPeriod({ period: "today" }, 1, "UTC", now)).toBeNull();
	expect(stepPeriod({ period: "today" }, -1, "UTC", now)).toEqual({
		period: "yesterday",
		from: undefined,
		to: undefined,
	});
	expect(stepPeriod({ period: "yesterday" }, 1, "UTC", now)).toEqual({
		period: "today",
		from: undefined,
		to: undefined,
	});
	expect(stepPeriod({ period: "yesterday" }, -1, "UTC", now)).toEqual({
		period: "custom",
		from: "2026-10-12",
		to: "2026-10-12",
	});
	expect(
		stepPeriod({ period: "custom", from: "2026-10-12", to: "2026-10-12" }, 1, "UTC", now),
	).toEqual({ period: "yesterday", from: undefined, to: undefined });

	// Rolling presets round-trip and refuse to step into the future
	expect(stepPeriod({ period: "7d" }, 1, "UTC", now)).toBeNull();
	const prev7 = stepPeriod({ period: "7d" }, -1, "UTC", now)!;
	expect(prev7).toEqual({ period: "custom", from: "2026-09-30", to: "2026-10-06" });
	expect(stepPeriod(prev7, 1, "UTC", now)).toEqual({
		period: "7d",
		from: undefined,
		to: undefined,
	});

	// Month / lastmonth / leap-year February
	const marLeap = Date.parse("2024-03-15T12:00:00Z");
	expect(stepPeriod({ period: "month" }, 1, "UTC", marLeap)).toBeNull();
	expect(stepPeriod({ period: "month" }, -1, "UTC", marLeap)).toEqual({
		period: "lastmonth",
		from: undefined,
		to: undefined,
	});
	expect(stepPeriod({ period: "lastmonth" }, 1, "UTC", marLeap)).toEqual({
		period: "month",
		from: undefined,
		to: undefined,
	});
	const janLeap = stepPeriod({ period: "lastmonth" }, -1, "UTC", marLeap)!;
	expect(janLeap).toEqual({ period: "custom", from: "2024-01-01", to: "2024-01-31" });
	expect(stepPeriod(janLeap, 1, "UTC", marLeap)).toEqual({
		period: "lastmonth",
		from: undefined,
		to: undefined,
	});

	// Year & 12mo round-trip
	expect(stepPeriod({ period: "year" }, 1, "UTC", now)).toBeNull();
	const prevYear = stepPeriod({ period: "year" }, -1, "UTC", now)!;
	expect(prevYear).toEqual({ period: "custom", from: "2025-01-01", to: "2025-12-31" });
	expect(stepPeriod(prevYear, 1, "UTC", now)).toEqual({
		period: "year",
		from: undefined,
		to: undefined,
	});
	expect(stepPeriod({ period: "12mo" }, 1, "UTC", now)).toBeNull();
	const prev12mo = stepPeriod({ period: "12mo" }, -1, "UTC", now)!;
	expect(prev12mo).toEqual({ period: "custom", from: "2024-11-01", to: "2025-10-31" });
	expect(stepPeriod(prev12mo, 1, "UTC", now)).toEqual({
		period: "12mo",
		from: undefined,
		to: undefined,
	});

	// DST day stepping in America/New_York (2026-03-08 is a 23-hour DST spring-forward day)
	const dstCustom = { period: "custom" as const, from: "2026-03-08", to: "2026-03-14" };
	const beforeDst = stepPeriod(dstCustom, -1, "America/New_York", now)!;
	expect(beforeDst).toEqual({ period: "custom", from: "2026-03-01", to: "2026-03-07" });
	expect(stepPeriod(beforeDst, 1, "America/New_York", now)).toEqual(dstCustom);

	// Clamps partial forward step to today instead of stepping into the future
	expect(
		stepPeriod({ period: "custom", from: "2026-10-08", to: "2026-10-12" }, 1, "UTC", now),
	).toEqual({ period: "custom", from: "2026-10-13", to: "2026-10-14" });
	expect(
		stepPeriod({ period: "custom", from: "2026-10-10", to: "2026-10-14" }, 1, "UTC", now),
	).toBeNull();

	// Realtime and all-time cannot be stepped
	expect(stepPeriod({ period: "realtime" }, -1, "UTC", now)).toBeNull();
	expect(stepPeriod({ period: "all" }, -1, "UTC", now)).toBeNull();
});

test("comparisonRange with matchDayOfWeek aligns weekdays by exact multiples of 7 days across periods and DST", () => {
	// Today (Wed 2026-10-14) with previous_period + matchDayOfWeek -> Wed 2026-10-07 (same local cutoff)
	const todayNow = Date.parse("2026-10-14T14:30:00Z");
	const todayRange = reportRange({ period: "today" }, todayNow, "UTC");
	const todayMatched = comparisonRange(
		{ period: "today", comparison: "previous_period", matchDayOfWeek: true },
		todayRange,
		"UTC",
	)!;
	expect(new Date(todayMatched.start).toISOString()).toBe("2026-10-07T00:00:00.000Z");
	expect(new Date(todayMatched.end).toISOString()).toBe("2026-10-07T14:30:00.000Z");
	expect(weekday(calendarDate(todayMatched.start, "UTC"))).toBe(
		weekday(calendarDate(todayRange.start, "UTC")),
	);

	// 10-day custom range (Mon 2026-10-05 .. Wed 2026-10-14) -> shifts by -14 days (Mon 2026-09-21 .. Wed 2026-09-30)
	const tenDay = reportRange(
		{ period: "custom", from: "2026-10-05", to: "2026-10-14" },
		Date.parse("2026-10-20T00:00:00Z"),
		"UTC",
	);
	const tenMatched = comparisonRange(
		{
			period: "custom",
			from: "2026-10-05",
			to: "2026-10-14",
			comparison: "previous_period",
			matchDayOfWeek: true,
		},
		tenDay,
		"UTC",
	)!;
	expect(calendarDate(tenMatched.start, "UTC")).toBe("2026-09-21");
	expect(calendarDate(tenMatched.end - 1, "UTC")).toBe("2026-09-30");
	expect(weekday(calendarDate(tenMatched.start, "UTC"))).toBe(1); // Monday
	expect(weekday(calendarDate(tenMatched.end - 1, "UTC"))).toBe(3); // Wednesday
	expect(tenMatched.end).toBeLessThanOrEqual(tenDay.start);

	// previous_year + matchDayOfWeek aligns to 52 weeks earlier (-364 days, same weekday)
	const yoyMatched = comparisonRange(
		{
			period: "custom",
			from: "2026-10-05",
			to: "2026-10-14",
			comparison: "previous_year",
			matchDayOfWeek: true,
		},
		tenDay,
		"UTC",
	)!;
	expect(calendarDate(yoyMatched.start, "UTC")).toBe("2025-10-06");
	expect(calendarDate(yoyMatched.end - 1, "UTC")).toBe("2025-10-15");
	expect(weekday(calendarDate(yoyMatched.start, "UTC"))).toBe(1); // Monday
	expect(weekday(calendarDate(yoyMatched.end - 1, "UTC"))).toBe(3); // Wednesday

	// DST transition in America/New_York: Mon 2026-03-09 09:00 EDT compares to Mon 2026-03-02 09:00 EST
	const nyRange = reportRange(
		{ period: "today" },
		Date.parse("2026-03-09T09:00:00-04:00"),
		"America/New_York",
	);
	const nyMatched = comparisonRange(
		{ period: "today", comparison: "previous_period", matchDayOfWeek: true },
		nyRange,
		"America/New_York",
	)!;
	expect(nyMatched.start).toBe(Date.parse("2026-03-02T00:00:00-05:00"));
	expect(nyMatched.end).toBe(Date.parse("2026-03-02T09:00:00-05:00"));

	// SiteSearch persists matchDayOfWeek only when true with previous_period/previous_year
	expect(
		compactSiteSearch(
			validateSiteSearch(
				{ period: "7d", comparison: "previous_period", matchDayOfWeek: "true" },
				["general"],
			),
		),
	).toEqual({ period: "7d", comparison: "previous_period", matchDayOfWeek: true });
	expect(
		compactSiteSearch(
			validateSiteSearch(
				{ period: "7d", comparison: "previous_period", matchDayOfWeek: false },
				["general"],
			),
		),
	).toEqual({ period: "7d", comparison: "previous_period" });
	expect(
		compactSiteSearch(
			validateSiteSearch({ period: "7d", matchDayOfWeek: "true" }, ["general"]),
		),
	).toEqual({ period: "7d" });
});
