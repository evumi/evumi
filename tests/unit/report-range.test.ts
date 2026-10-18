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
} from "../../apps/web/src/lib/report-range";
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
