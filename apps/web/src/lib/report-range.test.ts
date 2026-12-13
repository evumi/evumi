import { describe, expect, test } from "bun:test";
import { comparisonRange, dayStart, reportRange } from "./report-range";

/** Exact v0.4.1 reference implementation of shiftInstant for parity regression testing. */
function legacyShiftInstant(at: number, days: number, timezone: string) {
	const fmtDate = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	const fmtTime = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hourCycle: "h23",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	const date = fmtDate.format(at);
	const target = new Date(Date.parse(date + "T12:00:00Z") + days * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const nextTarget = new Date(Date.parse(target + "T12:00:00Z") + 86_400_000)
		.toISOString()
		.slice(0, 10);
	const key = target + " " + fmtTime.format(at);
	let candidate = dayStart(target, timezone);
	let hi = dayStart(nextTarget, timezone) - 1;
	while (candidate < hi) {
		const mid = Math.floor((candidate + hi) / 2);
		const stamp = fmtDate.format(mid) + " " + fmtTime.format(mid);
		if (stamp < key) candidate = mid + 1;
		else hi = mid;
	}
	return candidate + (at % 1000);
}

describe("report-range DST parity", () => {
	test("preserves v0.4.1 Europe/Berlin fall-back comparisonRange previous day exactly", () => {
		const now = Date.parse("2026-10-26T01:30:00Z"); // 02:30 CET
		const current = reportRange({ period: "today" }, now, "Europe/Berlin");
		const cmp = comparisonRange(
			{ period: "today", comparison: "previous_period" },
			current,
			"Europe/Berlin",
			now,
		);
		expect(cmp).toBeDefined();
		expect(new Date(cmp!.end).toISOString()).toBe("2026-10-25T01:30:00.000Z");
		expect(cmp!.start).toBe(legacyShiftInstant(current.start, -1, "Europe/Berlin"));
		expect(cmp!.end).toBe(legacyShiftInstant(current.end, -1, "Europe/Berlin"));
	});

	test("matches v0.4.1 across fall-back and spring-forward transitions in Western and Eastern zones", () => {
		const cases: Array<{ tz: string; iso: string }> = [
			{ tz: "Europe/Berlin", iso: "2026-10-26T01:30:00Z" },
			{ tz: "Europe/Berlin", iso: "2026-10-26T01:05:00Z" },
			{ tz: "Europe/Berlin", iso: "2026-03-30T00:30:00Z" },
			{ tz: "Europe/London", iso: "2026-10-26T01:30:00Z" },
			{ tz: "America/New_York", iso: "2026-11-02T06:30:00Z" },
			{ tz: "America/New_York", iso: "2026-03-09T06:30:00Z" },
			{ tz: "Australia/Sydney", iso: "2026-04-05T16:30:00Z" },
			{ tz: "Australia/Sydney", iso: "2026-10-04T16:30:00Z" },
			{ tz: "Australia/Lord_Howe", iso: "2026-04-05T15:15:00Z" },
			{ tz: "Pacific/Auckland", iso: "2026-04-05T14:30:00Z" },
			{ tz: "Pacific/Chatham", iso: "2026-04-05T14:15:00Z" },
			{ tz: "America/Havana", iso: "2026-11-02T05:30:00Z" },
			{ tz: "Asia/Shanghai", iso: "2026-06-15T08:00:00Z" },
		];
		for (const { tz, iso } of cases) {
			const now = Date.parse(iso);
			const current = reportRange({ period: "today" }, now, tz);
			const cmp = comparisonRange(
				{ period: "today", comparison: "previous_period" },
				current,
				tz,
				now,
			);
			expect(cmp).toBeDefined();
			expect(cmp!.start).toBe(legacyShiftInstant(current.start, -1, tz));
			expect(cmp!.end).toBe(legacyShiftInstant(current.end, -1, tz));
		}
	});

	test("custom comparisonRange honors deterministic now parameter", () => {
		const now = Date.parse("2026-12-13T12:34:56.000Z");
		const current = reportRange({ period: "yesterday" }, now, "UTC");
		const cmp = comparisonRange(
			{ period: "yesterday", comparison: "custom", compareFrom: "2026-12-13", compareTo: "2026-12-13" },
			current,
			"UTC",
			now,
		);
		expect(cmp).toEqual({
			start: Date.parse("2026-12-13T00:00:00.000Z"),
			end: now,
			interval: "day",
		});
	});
});
