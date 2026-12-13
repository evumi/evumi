import * as m from "@evumi/i18n/messages";
import { hourBuckets, zoneOffset } from "@evumi/shared";
const day = 86_400_000;
const MAX_TZ_CACHE = 64;
const MAX_DAY_START_CACHE = 512;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const dayStartCache = new Map<string, number>();

function getDateFormatter(timezone: string): Intl.DateTimeFormat {
	let fmt = dateFormatters.get(timezone);
	if (fmt) return fmt;
	fmt = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	if (dateFormatters.size >= MAX_TZ_CACHE) {
		dateFormatters.delete(dateFormatters.keys().next().value!);
	}
	dateFormatters.set(timezone, fmt);
	return fmt;
}

function getDateTimeFormatter(timezone: string): Intl.DateTimeFormat {
	let fmt = dateTimeFormatters.get(timezone);
	if (fmt) return fmt;
	fmt = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	if (dateTimeFormatters.size >= MAX_TZ_CACHE) {
		dateTimeFormatters.delete(dateTimeFormatters.keys().next().value!);
	}
	dateTimeFormatters.set(timezone, fmt);
	return fmt;
}

function localStamp(at: number, timezone: string): string {
	// en-GB formats as "DD/MM/YYYY, HH:MM:SS" -> convert to lexicographically sortable "YYYY-MM-DD HH:MM:SS"
	const parts = getDateTimeFormatter(timezone).formatToParts(at);
	let y = "", mo = "", d = "", h = "", mi = "", s = "";
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i]!;
		if (p.type === "year") y = p.value;
		else if (p.type === "month") mo = p.value;
		else if (p.type === "day") d = p.value;
		else if (p.type === "hour") h = p.value;
		else if (p.type === "minute") mi = p.value;
		else if (p.type === "second") s = p.value;
	}
	return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

export function calendarDate(at: number, timezone: string) {
	// en-CA always formats YYYY-MM-DD without allocating formatToParts arrays.
	const formatted = getDateFormatter(timezone).format(at);
	if (formatted.length === 10 && formatted[4] === "-" && formatted[7] === "-") {
		return formatted;
	}
	const parts = getDateFormatter(timezone).formatToParts(at);
	const part = (type: string) => parts.find((p) => p.type === type)!.value;
	return `${part("year")}-${part("month")}-${part("day")}`;
}
/** First instant of the first local calendar day, including DST transitions. */
export function calendarStart(end: number, days: number, timezone: string) {
	const target = new Date(
		Date.parse(`${calendarDate(end, timezone)}T00:00:00Z`) - (days - 1) * day,
	)
		.toISOString()
		.slice(0, 10);
	return dayStart(target, timezone);
}

export const periods = [
	{ id: "today", get label(): string { return m.today_d5f5a7(); }, key: "D" },
	{ id: "yesterday", get label(): string { return m.yesterday_0c1848(); }, key: "E" },
	{ id: "realtime", get label(): string { return m.realtime_c69ec2(); }, key: "R" },
	{ id: "24h", get label(): string { return m.last_24_hours_f1bb48(); }, key: "H", divider: true },
	{ id: "7d", get label(): string { return m.last_7_days_2b39b9(); }, key: "W" },
	{ id: "28d", get label(): string { return m.last_28_days_a0dce5(); }, key: "F" },
	{ id: "91d", get label(): string { return m.last_91_days_f809c6(); }, key: "N" },
	{ id: "month", get label(): string { return m.month_to_date_2bad2a(); }, key: "M", divider: true },
	{ id: "lastmonth", get label(): string { return m.last_month_f9e727(); }, key: "P" },
	{ id: "year", get label(): string { return m.year_to_date_d3598c(); }, key: "Y", divider: true },
	{ id: "12mo", get label(): string { return m.last_12_months_d1925a(); }, key: "L" },
	{ id: "all", get label(): string { return m.all_time_b28e21(); }, key: "A", divider: true },
	{ id: "custom", get label(): string { return m.custom_dates_a953fd(); }, key: "C" },
] as const;
export type Period = (typeof periods)[number]["id"];
export type DateSelection = {
	period?: Period;
	from?: string;
	to?: string;
	comparison?: "previous_period" | "previous_year" | "custom";
	compareFrom?: string;
	compareTo?: string;
	matchDayOfWeek?: boolean;
};
export type TimeRange = {
	start: number;
	end: number;
	interval: "minute" | "hour" | "day" | "month";
};
export function validDate(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^\d{4}-\d{2}-\d{2}$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().slice(0, 10) === value
	);
}
export function shiftDate(date: string, days: number) {
	return new Date(Date.parse(date + "T12:00:00Z") + days * day)
		.toISOString()
		.slice(0, 10);
}
export function dayStart(date: string, timezone: string) {
	const cacheKey = `${timezone}:${date}`;
	const cached = dayStartCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const utc = Date.parse(date + "T00:00:00Z");
	// Fast O(1) path via zoneOffset: handles 99.99% of days in 2 calls instead of a 29-step ms binary search.
	const off1 = zoneOffset(utc, timezone);
	let cand = utc - off1;
	const off2 = zoneOffset(cand, timezone);
	if (off2 !== off1) cand = utc - off2;
	let result: number;
	if (
		calendarDate(cand, timezone) >= date &&
		calendarDate(cand - 1, timezone) < date
	) {
		result = cand;
	} else {
		// Rare midnight-DST transition (e.g. America/Havana or America/Sao_Paulo): narrow in whole seconds.
		let lowSec = Math.floor((cand - 4 * 3_600_000) / 1000);
		let highSec = Math.ceil((cand + 4 * 3_600_000) / 1000);
		if (calendarDate(lowSec * 1000, timezone) >= date || calendarDate(highSec * 1000, timezone) < date) {
			lowSec = Math.floor((utc - 2 * day) / 1000);
			highSec = Math.ceil((utc + 2 * day) / 1000);
		}
		while (lowSec < highSec) {
			const mid = Math.floor((lowSec + highSec) / 2);
			if (calendarDate(mid * 1000, timezone) < date) lowSec = mid + 1;
			else highSec = mid;
		}
		result = lowSec * 1000;
	}
	if (dayStartCache.size >= MAX_DAY_START_CACHE) {
		dayStartCache.delete(dayStartCache.keys().next().value!);
	}
	dayStartCache.set(cacheKey, result);
	return result;
}
export function monthShift(date: string, delta: number) {
	const [y, m, d] = date.split("-").map(Number),
		target = new Date(Date.UTC(y!, m! - 1 + delta, 1)),
		last = new Date(
			Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
		).getUTCDate();
	target.setUTCDate(Math.min(d!, last));
	return target.toISOString().slice(0, 10);
}
function lastDayOfMonth(ym: string) {
	const [y, m] = ym.split("-").map(Number);
	return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
}
function calendarDays(from: string, to: string) {
	return (
		Math.round(
			(Date.parse(to + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / day,
		) + 1
	);
}
const STEP_ORIGIN = Symbol("stepOrigin");
type StepOrigin = "12mo" | "year";
type TrackedDateSelection = DateSelection & { [STEP_ORIGIN]?: StepOrigin };

function withStepOrigin(
	selection: DateSelection,
	origin?: StepOrigin,
): DateSelection {
	if (origin) {
		Object.defineProperty(selection, STEP_ORIGIN, {
			value: origin,
			enumerable: false,
			configurable: true,
		});
	}
	return selection;
}

/** Shift the selected calendar period backward (-1) or forward (+1) without entering the future. */
export function stepPeriod(
	selection: DateSelection,
	direction: -1 | 1,
	timezone: string,
	now = Date.now(),
	preferredPreset?: Period,
): DateSelection | null {
	const p = selection.period || "today";
	if (p === "realtime" || p === "all") return null;
	const today = calendarDate(now, timezone);
	const yesterday = shiftDate(today, -1);
	const thisMonthStart = today.slice(0, 8) + "01";
	const lastMonthStart = monthShift(thisMonthStart, -1);
	const preset = (period: Period): DateSelection => ({
		...selection,
		period,
		from: undefined,
		to: undefined,
	});
	const custom = (from: string, to: string): DateSelection => ({
		...selection,
		period: "custom",
		from,
		to,
	});
	const matchRange = (from: string, to: string): DateSelection => {
		const n = calendarDays(from, to);
		if (n === 1) {
			if (from === today) return preset("today");
			if (from === yesterday) return preset("yesterday");
		}
		if (to === yesterday) {
			if (n === 7) return preset("7d");
			if (n === 28) return preset("28d");
			if (n === 91) return preset("91d");
		}
		return custom(from, to);
	};
	switch (p) {
		case "today":
		case "24h":
			return direction === -1 ? preset("yesterday") : null;
		case "yesterday":
			return direction === 1
				? preset("today")
				: custom(shiftDate(today, -2), shiftDate(today, -2));
		case "7d":
		case "28d":
		case "91d": {
			if (direction === 1) return null;
			const n = parseInt(p);
			return custom(shiftDate(today, -2 * n), shiftDate(today, -n - 1));
		}
		case "month":
			return direction === -1 ? preset("lastmonth") : null;
		case "lastmonth": {
			if (direction === 1) return preset("month");
			const prev2 = monthShift(thisMonthStart, -2);
			return custom(prev2, lastDayOfMonth(prev2.slice(0, 7)));
		}
		case "year": {
			if (direction === 1) return null;
			const prevYear = Number(today.slice(0, 4)) - 1;
			return withStepOrigin(
				custom(`${prevYear}-01-01`, `${prevYear}-12-31`),
				"year",
			);
		}
		case "12mo": {
			if (direction === 1) return null;
			const curStart = monthShift(thisMonthStart, -11);
			return withStepOrigin(
				custom(monthShift(curStart, -12), shiftDate(curStart, -1)),
				"12mo",
			);
		}
		case "custom": {
			if (
				!validDate(selection.from) ||
				!validDate(selection.to) ||
				selection.from > selection.to
			)
				return null;
			const { from, to } = selection;
			const origin =
				(preferredPreset === "12mo" || preferredPreset === "year"
					? preferredPreset
					: undefined) ?? (selection as TrackedDateSelection)[STEP_ORIGIN];
			const twelveMoStart = monthShift(thisMonthStart, -11);
			if (
				origin === "12mo" &&
				from.endsWith("-01") &&
				to === lastDayOfMonth(monthShift(from, 11).slice(0, 7))
			) {
				const nextStart = monthShift(from, direction * 12);
				if (direction === 1 && nextStart > today) return null;
				if (direction === 1 && nextStart === twelveMoStart)
					return preset("12mo");
				const nextEnd = lastDayOfMonth(monthShift(nextStart, 11).slice(0, 7));
				return withStepOrigin(
					custom(nextStart, nextEnd > today ? today : nextEnd),
					"12mo",
				);
			}
			if (from.endsWith("-01-01") && to === `${from.slice(0, 4)}-12-31`) {
				const targetYear = Number(from.slice(0, 4)) + direction;
				const currentYear = Number(today.slice(0, 4));
				if (direction === 1 && targetYear === currentYear) return preset("year");
				if (direction === 1 && targetYear > currentYear) return null;
				return withStepOrigin(
					custom(`${targetYear}-01-01`, `${targetYear}-12-31`),
					origin,
				);
			}
			if (from.endsWith("-01") && to === lastDayOfMonth(from.slice(0, 7))) {
				const nextStart = monthShift(from, direction);
				if (direction === 1 && nextStart > today) return null;
				if (nextStart === thisMonthStart) return preset("month");
				if (nextStart === lastMonthStart) return preset("lastmonth");
				const nextEnd = lastDayOfMonth(nextStart.slice(0, 7));
				return custom(nextStart, nextEnd > today ? today : nextEnd);
			}
			if (
				from.endsWith("-01") &&
				to === lastDayOfMonth(monthShift(from, 11).slice(0, 7))
			) {
				const nextStart = monthShift(from, direction * 12);
				if (direction === 1 && nextStart > today) return null;
				if (direction === 1 && nextStart === twelveMoStart)
					return preset("12mo");
				const nextEnd = lastDayOfMonth(monthShift(nextStart, 11).slice(0, 7));
				return withStepOrigin(
					custom(nextStart, nextEnd > today ? today : nextEnd),
					"12mo",
				);
			}
			if (direction === 1 && to >= today) return null;
			const n = calendarDays(from, to);
			const nextFrom = shiftDate(from, direction * n);
			const nextTo = shiftDate(to, direction * n);
			if (direction === 1 && nextFrom > today) return null;
			const clampedTo = direction === 1 && nextTo > today ? today : nextTo;
			return matchRange(nextFrom, clampedTo);
		}
	}
}
export function reportRange(
	selection: DateSelection,
	now: number,
	timezone: string,
	firstEvent?: number | null,
): TimeRange {
	const p = selection.period || "today",
		today = calendarDate(now, timezone),
		startOf = (date: string) => dayStart(date, timezone);
	let start: number,
		end = now,
		interval: TimeRange["interval"] = "day";
	switch (p) {
		case "realtime":
			start = now - 30 * 60000;
			interval = "minute";
			break;
		case "24h":
			start = now - day;
			interval = "hour";
			break;
		case "today":
			start = startOf(today);
			interval = "hour";
			break;
		case "yesterday":
			start = startOf(shiftDate(today, -1));
			end = startOf(today);
			interval = "hour";
			break;
		case "7d":
		case "28d":
		case "91d":
			start = startOf(shiftDate(today, -parseInt(p)));
			end = startOf(today);
			break;
		case "month":
			start = startOf(today.slice(0, 8) + "01");
			break;
		case "lastmonth":
			end = startOf(today.slice(0, 8) + "01");
			start = startOf(monthShift(today.slice(0, 8) + "01", -1));
			break;
		case "year":
			start = startOf(today.slice(0, 4) + "-01-01");
			break;
		case "12mo":
			start = startOf(monthShift(today.slice(0, 8) + "01", -11));
			interval = "month";
			break;
		case "all":
			start = firstEvent ?? 0;
			interval = "month";
			break;
		case "custom":
			if (
				!validDate(selection.from) ||
				!validDate(selection.to) ||
				selection.from > selection.to
			)
				throw new Error(m.choose_a_valid_date_range_44c9eb());
			start = startOf(selection.from);
			end = Math.min(now, startOf(shiftDate(selection.to, 1)));
			if (end <= start) throw new Error(m.the_date_range_cannot_be_7c1940());
			interval = end - start > 366 * day ? "month" : "day";
			break;
	}
	return { start, end, interval };
}
/** Non-throwing variant of reportRange for URL/render paths; malformed custom ranges fall back to today. */
export function safeReportRange(
	selection: DateSelection,
	now: number,
	timezone: string,
	firstEvent?: number | null,
): TimeRange {
	try {
		return reportRange(selection, now, timezone, firstEvent);
	} catch {
		return reportRange({ period: "today" }, now, timezone, firstEvent);
	}
}
/** Normalize a DateSelection so invalid/future custom dates fall back cleanly to today. */
export function safeDateSelection(
	selection: DateSelection,
	now: number,
	timezone: string,
): DateSelection {
	if (selection.period !== "custom") return selection;
	try {
		reportRange(selection, now, timezone);
		return selection;
	} catch {
		return { ...selection, period: "today", from: undefined, to: undefined };
	}
}
/** Preserve the same local clock time across calendar/DST shifts. */
function shiftInstant(at: number, days: number, timezone: string) {
	const srcStamp = localStamp(at, timezone);
	const date = srcStamp.slice(0, 10);
	const time = srcStamp.slice(11);
	const target = shiftDate(date, days);
	const key = `${target} ${time}`;
	const ms = ((at % 1000) + 1000) % 1000;
	// Fast O(1) path via zoneOffset whenever the offset is constant within ±6h of the target instant
	// (99.86% of instants across all IANA zones). Near a DST transition, fall back to the exact
	// day-bounded binary search with the cached formatter so repeated/skipped wall times match v0.4.1.
	const wallUtc = Date.parse(`${target}T${time}Z`);
	const approx = wallUtc - zoneOffset(wallUtc, timezone);
	const offBefore = zoneOffset(approx - 6 * 3_600_000, timezone);
	const offAfter = zoneOffset(approx + 6 * 3_600_000, timezone);
	if (offBefore === offAfter) {
		const cand = wallUtc - offBefore;
		if (localStamp(cand, timezone) === key) return cand + ms;
	}
	let candidate = dayStart(target, timezone);
	let hi = dayStart(shiftDate(target, 1), timezone) - 1;
	while (candidate < hi) {
		const mid = Math.floor((candidate + hi) / 2);
		if (localStamp(mid, timezone) < key) candidate = mid + 1;
		else hi = mid;
	}
	return candidate + ms;
}
export function comparisonRange(
	selection: DateSelection,
	current: TimeRange,
	timezone: string,
	now = Date.now(),
): TimeRange | undefined {
	if (!selection.comparison || selection.period === "realtime") return;
	if (selection.comparison === "custom") {
		try {
			return reportRange(
				{
					period: "custom",
					from: selection.compareFrom,
					to: selection.compareTo,
				},
				now,
				timezone,
			);
		} catch {
			return undefined;
		}
	}
	const startDate = calendarDate(current.start, timezone),
		endDate = calendarDate(current.end - 1, timezone);
	const days = calendarDays(startDate, endDate);
	if (selection.comparison === "previous_year") {
		if (selection.matchDayOfWeek) {
			const yearDelta = Math.round(
				(Date.parse(monthShift(startDate, -12) + "T12:00:00Z") -
					Date.parse(startDate + "T12:00:00Z")) /
					day,
			);
			let shiftDays = Math.round(yearDelta / 7) * 7;
			if (days > -shiftDays) shiftDays = -Math.ceil(days / 7) * 7;
			return {
				...current,
				start: Math.max(0, shiftInstant(current.start, shiftDays, timezone)),
				end: shiftInstant(current.end, shiftDays, timezone),
			};
		}
		const shiftYear = (at: number) => {
			const date = calendarDate(at, timezone),
				delta = Math.round(
					(Date.parse(monthShift(date, -12)) - Date.parse(date)) / day,
				);
			return shiftInstant(at, delta, timezone);
		};
		return {
			...current,
			start: shiftYear(current.start),
			end: shiftYear(current.end),
		};
	}
	if (selection.matchDayOfWeek) {
		const alignedDays =
			selection.period === "24h" ? 7 : Math.ceil(days / 7) * 7;
		return {
			...current,
			start: Math.max(0, shiftInstant(current.start, -alignedDays, timezone)),
			end: shiftInstant(current.end, -alignedDays, timezone),
		};
	}
	if (selection.period === "24h" && selection.comparison === "previous_period")
		return { ...current, start: current.start - day, end: current.end - day };
	if (
		selection.period === "lastmonth" &&
		selection.comparison === "previous_period"
	)
		return {
			...current,
			start: dayStart(monthShift(startDate, -1), timezone),
			end: current.start,
		};
	return {
		...current,
		start: Math.max(0, shiftInstant(current.start, -days, timezone)),
		end: shiftInstant(current.end, -days, timezone),
	};
}
export function seriesPoints<T extends { date: string }>(
	rows: T[],
	range: TimeRange,
	timezone: string,
	empty: Omit<T, "date">,
): T[] {
	const map = new Map(rows.map((r) => [r.date, r])),
		keys: string[] = [];
	if (range.interval === "hour") {
		// Same bucket start instants as the server, including DST changes.
		for (const at of hourBuckets(range.start, range.end, timezone)) keys.push(String(at));
	} else if (range.interval === "minute") {
		for (let at = Math.floor(range.start / 60000) * 60000; at < range.end; at += 60000)
			keys.push(String(at));
	} else {
		let date = calendarDate(range.start, timezone),
			last = calendarDate(range.end - 1, timezone);
		if (range.interval === "month") {
			date = date.slice(0, 7) + "-01";
			last = last.slice(0, 7) + "-01";
		}
		while (date <= last && keys.length < 1200) {
			keys.push(date);
			date =
				range.interval === "month" ? monthShift(date, 1) : shiftDate(date, 1);
		}
	}
	// Zero filling must never hide a returned row, even if a key fell outside the grid.
	const known = new Set(keys), extra = rows.filter((r) => !known.has(r.date)).map((r) => r.date);
	if (extra.length) {
		keys.push(...extra);
		const instants = range.interval === "hour" || range.interval === "minute";
		keys.sort((a, b) => (instants ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0));
	}
	return keys.map((date) => map.get(date) || ({ ...empty, date } as T));
}
