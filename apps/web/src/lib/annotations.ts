import type { Annotation } from "@evumi/shared";

const parts = (at: number, timezone: string) => {
	const values = new Intl.DateTimeFormat("en", {
		timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
	}).formatToParts(at);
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

/** Annotations in `[start, end)` placed on the series keys of that range. */
export function annotationMarkers(annotations: readonly Annotation[], keys: readonly string[], range: { start: number; end: number }, timezone: string) {
	return annotations.flatMap((a) => {
		if (a.timestamp < range.start || a.timestamp >= range.end) return [];
		const date = annotationBucket(a.timestamp, keys, timezone);
		return date ? [{ id: a.id, date }] : [];
	});
}

/** Date and time in the site timezone, e.g. for a marker or a list row. */
export function formatAnnotationTime(at: number, timezone: string, locale: string) {
	return new Date(at).toLocaleString(locale, { timeZone: timezone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
