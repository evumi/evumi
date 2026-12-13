import type { Annotation } from "@evumi/shared";
import { calendarDate, dayStart, monthShift, shiftDate } from "./report-range";

type Interval = "minute" | "hour" | "day" | "month";

const annotationFormatters = new Map<string, Intl.DateTimeFormat>();
const parts = (at: number, timezone: string) => {
	let fmt = annotationFormatters.get(timezone);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en", {
			timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
		});
		if (annotationFormatters.size >= 64) {
			annotationFormatters.delete(annotationFormatters.keys().next().value!);
		}
		annotationFormatters.set(timezone, fmt);
	}
	const values = fmt.formatToParts(at);
	const part = (type: string) => values.find((p) => p.type === type)!.value;
	return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute") };
};

/** `YYYY-MM-DDTHH:mm` wall-clock time in the site timezone, for a datetime-local input. */
export function zonedInputValue(at: number, timezone: string) {
	const p = parts(at, timezone);
	return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * The instant a site-timezone wall-clock time names. A time skipped by a DST change resolves
 * forward; a repeated one resolves to its first occurrence. Null for an invalid value.
 */
export function zonedInputInstant(value: string, timezone: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
	if (!match) return null;
	const [, y, mo, d, h, mi] = match.map(Number) as number[];
	const wall = Date.UTC(y!, mo! - 1, d!, h!, mi!);
	if (!Number.isFinite(wall) || new Date(wall).getUTCDate() !== d) return null;
	const offset = (at: number) => {
		const p = parts(at, timezone);
		return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(at / 60000) * 60000;
	};
	// The offset an hour either side of the wall time; the earlier candidate that maps back wins.
	const candidates = [wall - offset(wall - 3600000 * 3), wall - offset(wall + 3600000 * 3)].sort((a, b) => a - b);
	for (const at of candidates) if (zonedInputValue(at, timezone) === value) return at;
	return Math.max(...candidates);
}

/**
 * The series key an instant falls in: the last bucket starting at or before it. Keys are bucket
 * start instants (minute/hour series) or site-timezone dates (day/month series). Undefined when
 * the instant is before the first bucket.
 */
export function annotationBucket(at: number, keys: readonly string[], timezone: string): string | undefined {
	if (!keys.length) return undefined;
	const instants = /^\d+$/.test(keys[0]!);
	let target: string | number = at;
	if (!instants) {
		const p = parts(at, timezone);
		target = `${p.year}-${p.month}-${p.day}`;
	}
	let found: string | undefined;
	for (const key of keys) {
		if (instants ? Number(key) <= (target as number) : key <= (target as string)) found = key;
		else break;
	}
	return found;
}

/** The instant a series bucket ends: the next minute, hour, site-timezone day or month. */
export function bucketEnd(key: string, interval: Interval, timezone: string) {
	if (interval === "minute") return Number(key) + 60000;
	if (interval === "hour") return Number(key) + 3600000;
	return dayStart(interval === "month" ? monthShift(key, 1) : shiftDate(key, 1), timezone);
}

/**
 * Annotations from `start` to the end of the last bucket, placed on the series keys of that range.
 * A live range ("today", "realtime") ends at the last refresh, but its last bucket runs on, so an
 * annotation added just now shows at once instead of after the next refresh. A past range ends
 * where its last bucket does, so nothing changes there.
 */
export function annotationMarkers(
	annotations: readonly Annotation[], keys: readonly string[], range: { start: number; end: number; interval: Interval }, timezone: string,
) {
	const last = keys.at(-1);
	const end = last === undefined ? range.end : Math.max(range.end, bucketEnd(last, range.interval, timezone));
	return annotations.flatMap((a) => {
		if (a.timestamp < range.start || a.timestamp >= end) return [];
		const date = annotationBucket(a.timestamp, keys, timezone);
		return date ? [{ id: a.id, date }] : [];
	});
}

/**
 * Where the chart's annotation list starts: the beginning of the site-timezone day that holds the
 * range start. Rolling ranges (realtime, last 24 hours) move their start on every refresh; the list
 * query keeps one key per day and the chart filters to the range itself.
 */
export function annotationListStart(start: number, timezone: string) {
	return Math.max(0, dayStart(calendarDate(start, timezone), timezone));
}

/** Date and time in the site timezone, e.g. for a marker or a list row. */
export function formatAnnotationTime(at: number, timezone: string, locale: string) {
	return new Date(at).toLocaleString(locale, { timeZone: timezone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
