import { HttpError, object, string } from "./index";
import { validFilters, type ReportFilter } from "./reports";

export const retentionIntervals = ["day", "week", "month"] as const;
export type RetentionInterval = (typeof retentionIntervals)[number];

export const RETENTION_MAX_BUCKETS: Record<RetentionInterval, number> = {
	day: 30,
	week: 16,
	month: 12,
};

export const RETENTION_DEFAULT_BUCKETS: Record<RetentionInterval, number> = {
	day: 14,
	week: 8,
	month: 6,
};

export const RETENTION_MAX_COHORTS = 90;

export type RetentionEventSpec =
	| { kind: "any" }
	| { kind: "pageview"; pathname?: string }
	| { kind: "event"; name: string }
	| { kind: "goal"; goalId: string };

export type RetentionRequest = {
	start: number;
	end: number;
	interval: RetentionInterval;
	maxBuckets?: number;
	cohortEvent?: RetentionEventSpec;
	returnEvent?: RetentionEventSpec;
	filters?: ReportFilter[];
	includeImported?: boolean;
};

export type ValidatedRetentionRequest = {
	start: number;
	end: number;
	interval: RetentionInterval;
	maxBuckets: number;
	cohortEvent: RetentionEventSpec;
	returnEvent: RetentionEventSpec;
	filters: ReportFilter[];
	includeImported: boolean;
};

export type RetentionBucket = {
	offset: number;
	visitors: number;
	/** Retention percentage in 0..100, rounded to 1 decimal place. */
	rate: number;
};

export type RetentionCohortRow = {
	/** Cohort start formatted as YYYY-MM-DD for day/week, or YYYY-MM for month. */
	cohort: string;
	size: number;
	buckets: RetentionBucket[];
};

export type RetentionAverageBucket = {
	offset: number;
	visitors: number;
	eligibleUsers: number;
	/** Weighted retention percentage in 0..100, rounded to 1 decimal place. */
	rate: number;
};

export type RetentionReport = {
	interval: RetentionInterval;
	maxBuckets: number;
	totalCohorts: number;
	totalUsers: number;
	averageRetention: RetentionAverageBucket[];
	cohorts: RetentionCohortRow[];
	identityMode: "cookieless" | "browser";
	multiDayReliable: boolean;
	truncated?: boolean;
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_RANGE_MS = 100 * 366 * 86_400_000;

export function validRetentionInterval(value: unknown): RetentionInterval {
	if (typeof value !== "string" || !retentionIntervals.includes(value as RetentionInterval)) {
		throw new HttpError(400, "Invalid retention interval; expected day, week, or month");
	}
	return value as RetentionInterval;
}

export function validRetentionEventSpec(raw: unknown, field = "event"): RetentionEventSpec {
	if (raw === undefined || raw === null) return { kind: "any" };
	const v = object(raw);
	const kind = v.kind;
	if (kind === "any") {
		return { kind: "any" };
	}
	if (kind === "pageview") {
		if (v.pathname === undefined) return { kind: "pageview" };
		if (typeof v.pathname !== "string") {
			throw new HttpError(400, `Invalid ${field} pathname`);
		}
		const pathname = v.pathname.trim();
		if (!pathname) return { kind: "pageview" };
		if (pathname.length > 2000 || !pathname.startsWith("/") || CONTROL_CHARS.test(pathname)) {
			throw new HttpError(400, `Invalid ${field} pathname; page paths must begin with /`);
		}
		return { kind: "pageview", pathname };
	}
	if (kind === "event") {
		const name = string(v.name, `${field} name`, 200);
		if (CONTROL_CHARS.test(name)) {
			throw new HttpError(400, `Invalid ${field} name`);
		}
		if (name === "engagement") {
			throw new HttpError(400, "engagement is a reserved internal event");
		}
		return { kind: "event", name };
	}
	if (kind === "goal") {
		const goalId = string(v.goalId, `${field} goalId`, 200);
		if (CONTROL_CHARS.test(goalId)) {
			throw new HttpError(400, `Invalid ${field} goalId`);
		}
		return { kind: "goal", goalId };
	}
	throw new HttpError(400, `Invalid ${field} kind; expected any, pageview, event, or goal`);
}

export function validRetentionRequest(raw: unknown): ValidatedRetentionRequest {
	const v = object(raw);
	if (v.includeImported !== undefined && typeof v.includeImported !== "boolean") {
		throw new HttpError(400, "Invalid includeImported");
	}
	const start = Number(v.start);
	const end = Number(v.end);
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start ||
		end - start > MAX_RANGE_MS
	) {
		throw new HttpError(400, "Date range must be a positive interval of at most 100 years");
	}
	const interval = v.interval === undefined ? "day" : validRetentionInterval(v.interval);
	const maxLimit = RETENTION_MAX_BUCKETS[interval];
	let maxBuckets = RETENTION_DEFAULT_BUCKETS[interval];
	if (v.maxBuckets !== undefined) {
		if (typeof v.maxBuckets !== "number" || !Number.isInteger(v.maxBuckets) || v.maxBuckets < 1 || v.maxBuckets > maxLimit) {
			throw new HttpError(400, `maxBuckets for ${interval} retention must be an integer between 1 and ${maxLimit}`);
		}
		maxBuckets = v.maxBuckets;
	}
	const cohortEvent = validRetentionEventSpec(v.cohortEvent, "cohortEvent");
	const returnEvent = validRetentionEventSpec(v.returnEvent, "returnEvent");
	const filters = validFilters(v.filters);
	return {
		start,
		end,
		interval,
		maxBuckets,
		cohortEvent,
		returnEvent,
		filters,
		includeImported: v.includeImported !== false,
	};
}
