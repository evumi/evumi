import { HttpError, object } from "./index";

/**
 * Chart annotations: a point in time on a site's trend chart (a release, a campaign, an outage).
 * Point-in-time only; ranges are not stored.
 */
export const maxAnnotationTextLength = 200;
/** Annotations kept per site. */
export const annotationLimit = 1000;
/** Rows one list response returns at most. */
export const maxAnnotationListLimit = 1000;
export const annotationSources = ["console", "api", "integration"] as const;
export type AnnotationSource = (typeof annotationSources)[number];

/** Who added an annotation; the id and name are null once that account, key or client is gone. */
export type AnnotationCreator = { type: "user" | "apiKey" | "integration"; id: string | null; name: string | null };

export type Annotation = {
	id: string;
	siteId: string;
	/** UTC epoch milliseconds; shown in the site's timezone. */
	timestamp: number;
	/** Plain text, 1–200 characters. Always render it escaped. */
	text: string;
	source: AnnotationSource;
	creator: AnnotationCreator;
	createdAt: number;
	updatedAt: number;
};

export type AnnotationList = {
	annotations: Annotation[];
	/** More annotations match the range than `limit` returned (newest are returned first). */
	hasMore: boolean;
	/** Whether the reader may add, edit and delete annotations on this site. */
	canEdit: boolean;
};

// 2000-01-01; earlier instants are almost certainly a unit mistake (seconds instead of milliseconds).
const earliest = 946684800000;
const year = 366 * 86400000;

/** Plain, single-line text, trimmed; length counts characters, not UTF-16 units. */
export function validAnnotationText(value: unknown): string {
	const text = typeof value === "string" ? value.trim() : "";
	const length = [...text].length;
	if (!length || length > maxAnnotationTextLength || /[\u0000-\u001f\u007f]/.test(text))
		throw new HttpError(400, `Annotation text must be 1–${maxAnnotationTextLength} characters on one line`);
	return text;
}

/** UTC milliseconds, or an ISO 8601 date-time with an explicit offset. Up to a year ahead. */
export function validAnnotationTime(value: unknown, now = Date.now()): number {
	let at = Number.NaN;
	if (typeof value === "number") at = value;
	else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) at = Date.parse(value);
	if (!Number.isSafeInteger(at) || at < earliest || at > now + year)
		throw new HttpError(400, "Annotation timestamp must be UTC milliseconds (or ISO 8601 with an offset) between 2000 and one year from now");
	return at;
}

export function validAnnotationInput(input: unknown, partial = false, now = Date.now()): { text?: string; timestamp?: number } {
	const v = object(input);
	for (const key of Object.keys(v))
		if (!["text", "timestamp"].includes(key)) throw new HttpError(400, `Unknown annotation field: ${key.slice(0, 40)}`);
	if (!partial && v.text === undefined) throw new HttpError(400, "An annotation needs text");
	if (partial && v.text === undefined && v.timestamp === undefined) throw new HttpError(400, "Provide text or timestamp");
	return {
		...(v.text === undefined ? {} : { text: validAnnotationText(v.text) }),
		// A new annotation without a time marks now, e.g. a deployment that just went live.
		...(v.timestamp === undefined ? partial ? {} : { timestamp: now } : { timestamp: validAnnotationTime(v.timestamp, now) }),
	};
}

/** `[start, end)` and limit from query strings; both bounds optional. */
export function validAnnotationRange(query: Record<string, unknown>, defaultLimit = 100): { start?: number; end?: number; limit: number } {
	const int = (value: unknown, name: string) => {
		if (value === undefined) return undefined;
		const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : Number.NaN;
		if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `Invalid ${name}`);
		return n;
	};
	const start = int(query.start, "start"), end = int(query.end, "end"), limit = int(query.limit, "limit") ?? defaultLimit;
	if (start !== undefined && end !== undefined && end <= start) throw new HttpError(400, "end must be after start");
	if (limit < 1 || limit > maxAnnotationListLimit) throw new HttpError(400, `limit must be between 1 and ${maxAnnotationListLimit}`);
	return { start, end, limit };
}
