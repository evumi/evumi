import * as m from "@evumi/i18n/messages";
const day = 86_400_000;
export function calendarDate(at: number, timezone: string) {
	const parts = new Intl.DateTimeFormat("en", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(at);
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
	const utc = Date.parse(`${target}T00:00:00Z`);
	let low = utc - 2 * day,
		high = utc + 2 * day;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (calendarDate(mid, timezone) < target) low = mid + 1;
		else high = mid;
	}
	return low;
}

export const periods = [
	{ id: "today", get label() { return m.today_d5f5a7(); }, key: "D" },
	{ id: "yesterday", get label() { return m.yesterday_0c1848(); }, key: "E" },
	{ id: "realtime", get label() { return m.realtime_c69ec2(); }, key: "R" },
	{ id: "24h", get label() { return m.last_24_hours_f1bb48(); }, key: "H", divider: true },
	{ id: "7d", get label() { return m.last_7_days_2b39b9(); }, key: "W" },
	{ id: "28d", get label() { return m.last_28_days_a0dce5(); }, key: "F" },
	{ id: "91d", get label() { return m.last_91_days_f809c6(); }, key: "N" },
	{ id: "month", get label() { return m.month_to_date_2bad2a(); }, key: "M", divider: true },
	{ id: "lastmonth", get label() { return m.last_month_f9e727(); }, key: "P" },
	{ id: "year", get label() { return m.year_to_date_d3598c(); }, key: "Y", divider: true },
	{ id: "12mo", get label() { return m.last_12_months_d1925a(); }, key: "L" },
	{ id: "all", get label() { return m.all_time_b28e21(); }, key: "A", divider: true },
	{ id: "custom", get label() { return m.custom_dates_a953fd(); }, key: "C" },
] as const;
export type Period = (typeof periods)[number]["id"];
export type DateSelection = {
	period?: Period;
	from?: string;
	to?: string;
	comparison?: "previous_period" | "previous_year" | "custom";
	compareFrom?: string;
	compareTo?: string;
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
	const utc = Date.parse(date + "T00:00:00Z");
	let low = utc - 2 * day,
		high = utc + 2 * day;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (calendarDate(mid, timezone) < date) low = mid + 1;
		else high = mid;
	}
	return low;
}
function monthShift(date: string, delta: number) {
	const [y, m, d] = date.split("-").map(Number),
		target = new Date(Date.UTC(y!, m! - 1 + delta, 1)),
		last = new Date(
			Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
		).getUTCDate();
	target.setUTCDate(Math.min(d!, last));
	return target.toISOString().slice(0, 10);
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
/** Preserve the same local clock time across calendar/DST shifts. */
function shiftInstant(at: number, days: number, timezone: string) {
	const date = calendarDate(at, timezone),
		target = shiftDate(date, days);
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hourCycle: "h23",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).format(at);
	let candidate = dayStart(target, timezone),
		hi = dayStart(shiftDate(target, 1), timezone) - 1;
	const key = target + " " + parts;
	while (candidate < hi) {
		const mid = Math.floor((candidate + hi) / 2),
			stamp =
				calendarDate(mid, timezone) +
				" " +
				new Intl.DateTimeFormat("en-GB", {
					timeZone: timezone,
					hourCycle: "h23",
					hour: "2-digit",
					minute: "2-digit",
					second: "2-digit",
				}).format(mid);
		if (stamp < key) candidate = mid + 1;
		else hi = mid;
	}
	return candidate + (at % 1000);
}
export function comparisonRange(
	selection: DateSelection,
	current: TimeRange,
	timezone: string,
): TimeRange | undefined {
	if (!selection.comparison || selection.period === "realtime") return;
	if (selection.comparison === "custom")
		return reportRange(
			{
				period: "custom",
				from: selection.compareFrom,
				to: selection.compareTo,
			},
			Date.now(),
			timezone,
		);
	const startDate = calendarDate(current.start, timezone),
		endDate = calendarDate(current.end - 1, timezone);
	let days =
		Math.round((Date.parse(endDate) - Date.parse(startDate)) / day) + 1;
	if (selection.comparison === "previous_year") {
    const shiftYear=(at:number)=>{const date=calendarDate(at,timezone),delta=Math.round((Date.parse(monthShift(date,-12))-Date.parse(date))/day);return shiftInstant(at,delta,timezone);};
    return {...current,start:shiftYear(current.start),end:shiftYear(current.end)};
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
/** Local wall-clock minus UTC at an instant, in milliseconds. */
function zoneOffset(at: number, timezone: string) {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).formatToParts(at);
	const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
	const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
	return local - Math.floor(at / 60000) * 60000;
}
export function seriesPoints<T extends { date: string }>(
	rows: T[],
	range: TimeRange,
	timezone: string,
	empty: Omit<T, "date">,
): T[] {
	const map = new Map(rows.map((r) => [r.date, r])),
		keys: string[] = [];
	if (range.interval === "hour" || range.interval === "minute") {
		const step = range.interval === "hour" ? 3600000 : 60000;
		// Align hours to the site's local clock, matching the server's bucket keys.
		const offset = range.interval === "hour" ? zoneOffset(range.start, timezone) : 0;
		for (
			let at = Math.floor((range.start + offset) / step) * step - offset;
			at < range.end;
			at += step
		)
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
	return keys.map((date) => map.get(date) || ({ ...empty, date } as T));
}
