import { HttpError, object, type GoalDefinition } from "./index";
import { validFilters, type ReportFilter } from "./reports";
import type { StatsDimension, StatsFilter } from "./stats";

/** Dashboard and Stats requests share the report filter limit, including expanded segments. */
export const maxReportFilters = 12;
export const maxSegmentNameLength = 100;
export const segmentTypes = ["personal", "site"] as const;
export type SegmentType = (typeof segmentTypes)[number];

/** A saved filter set. Personal segments are visible only to their owner. */
export type SavedSegment = {
	id: string;
	siteId: string;
	name: string;
	type: SegmentType;
	filters: ReportFilter[];
	/** Who created the segment; null once that account is gone. */
	createdBy: string | null;
	createdByName: string | null;
	createdAt: number;
	updatedAt: number;
	/** Whether the reading principal may rename, change or delete it. */
	canEdit: boolean;
};

/** A reference to a saved segment inside a request; the app server expands it. */
export type SegmentFilter = { dimension: "segment"; operator: "is"; values: string[] };
/** Filters a dashboard keeps in its URL: report filters plus segment references. */
export type DashboardFilter = ReportFilter | SegmentFilter;

export const isSegmentFilter = (filter: { dimension: string }): filter is SegmentFilter =>
	filter.dimension === "segment";

function segmentId(raw: Record<string, unknown>): string {
	if (raw.operator !== "is") throw new HttpError(400, "Segment filters use is");
	const values = raw.values;
	if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== "string" || !values[0] || values[0].length > 200)
		throw new HttpError(400, "A segment filter takes exactly one segment ID");
	return values[0];
}

export function validSegmentName(value: unknown): string {
	const name = typeof value === "string" ? value.trim() : "";
	if (!name || name.length > maxSegmentNameLength || /[\u0000-\u001f\u007f]/.test(name))
		throw new HttpError(400, `Segment names must be 1–${maxSegmentNameLength} characters`);
	return name;
}

/** The stored filter list: report filters only, at least one, never another segment. */
export function validSegmentFilters(value: unknown): ReportFilter[] {
	if (!Array.isArray(value) || !value.length) throw new HttpError(400, "A segment needs at least one filter");
	if (value.some((f) => f && typeof f === "object" && (f as { dimension?: unknown }).dimension === "segment"))
		throw new HttpError(400, "A segment cannot include another segment");
	return validFilters(value);
}

export function validSegmentInput(input: unknown, partial = false): { name?: string; type?: SegmentType; filters?: ReportFilter[] } {
	const v = object(input);
	for (const key of Object.keys(v))
		if (!["name", "type", "filters"].includes(key)) throw new HttpError(400, `Unknown segment field: ${key.slice(0, 40)}`);
	if (v.type !== undefined && !segmentTypes.includes(v.type as SegmentType)) throw new HttpError(400, "Segment type must be personal or site");
	if (!partial && (v.name === undefined || v.filters === undefined)) throw new HttpError(400, "A segment needs a name and filters");
	return {
		...(v.name === undefined ? {} : { name: validSegmentName(v.name) }),
		...(v.type === undefined ? partial ? {} : { type: "personal" as const } : { type: v.type as SegmentType }),
		...(v.filters === undefined ? {} : { filters: validSegmentFilters(v.filters) }),
	};
}

/** Validates a dashboard filter list without expanding it, for URLs and client state. */
export function validDashboardFilters(input: unknown): DashboardFilter[] {
	if (input === undefined) return [];
	if (!Array.isArray(input) || input.length > maxReportFilters)
		throw new HttpError(400, `At most ${maxReportFilters} filters are supported`);
	const segments = new Map<number, SegmentFilter>();
	input.forEach((raw, i) => {
		const f = object(raw);
		if (f.dimension === "segment") segments.set(i, { dimension: "segment", operator: "is", values: [segmentId(f)] });
	});
	const rest = validFilters(input.filter((_, i) => !segments.has(i)));
	let next = 0;
	return input.map((_, i) => segments.get(i) ?? rest[next++]!);
}

/**
 * Replaces each `segment is <id>` with the segment's stored filters, in place, after the
 * caller has authorized the site. `resolve` throws for unknown or invisible segments.
 * Input without segment filters is returned unchanged so ordinary validation reports errors.
 */
export function expandSegmentFilters(input: unknown, resolve: (id: string) => ReportFilter[]): unknown {
	if (!Array.isArray(input) || !input.some((f) => f && typeof f === "object" && (f as { dimension?: unknown }).dimension === "segment"))
		return input;
	if (input.length > maxReportFilters) throw new HttpError(400, `At most ${maxReportFilters} filters are supported`);
	const expanded = input.flatMap((raw) => {
		const f = object(raw);
		return f.dimension === "segment" ? resolve(segmentId(f)) : [raw];
	});
	if (expanded.length > maxReportFilters)
		throw new HttpError(400, `The segment and other filters together exceed ${maxReportFilters} filters; remove some filters`);
	return expanded;
}

const statsDimensionOf: Record<string, StatsDimension> = {
	page: "event:page", entry_page: "visit:entry_page", exit_page: "visit:exit_page", hostname: "event:hostname",
	event: "event:name", source: "visit:source", channel: "visit:channel", referrer: "visit:referrer",
	browser: "visit:browser", browser_version: "visit:browser_version", os: "visit:os", os_version: "visit:os_version",
	device: "visit:device", country: "visit:country", city: "visit:city_name",
	utm_source: "visit:utm_source", utm_medium: "visit:utm_medium", utm_campaign: "visit:utm_campaign",
	utm_content: "visit:utm_content", utm_term: "visit:utm_term",
};

/** Stored region text that is an ISO 3166-2 code rather than a subdivision name, as Stats recognizes it. */
const regionCodePattern = /^[A-Z]{2}-[A-Z0-9]+$/;

const negate = (f: StatsFilter): StatsFilter =>
	f[0] === "is" ? ["is_not", f[1], f[2]] : f[0] === "contains" ? ["contains_not", f[1], f[2]] : ["not", f];

/**
 * The dashboard compares the event's stored region text: the English subdivision name, or the
 * `CC-SUB` code when only the code is known (some edge headers, MMDB records without a name).
 * Stats splits that text: `visit:region_name` is the name ('' for code-only text) and
 * `visit:region` the code (region_code first). Names therefore match `visit:region_name`; code
 * and empty values match `visit:region` only where there is no name, so "US-TX" does not also
 * count visits stored as "Texas".
 */
function regionMatch(op: "is" | "contains", values: string[]): StatsFilter {
	const names = op === "is" ? values.filter((v) => v && !regionCodePattern.test(v)) : values;
	const codes = op === "is" ? values.filter((v) => !v || regionCodePattern.test(v)) : values;
	const named: StatsFilter | null = names.length ? [op, "visit:region_name", names] : null;
	const coded: StatsFilter | null = codes.length ? ["and", [["is", "visit:region_name", [""]], [op, "visit:region", codes]]] : null;
	return named && coded ? ["or", [named, coded]] : (named ?? coded)!;
}

function regionToStats(f: ReportFilter): StatsFilter {
	switch (f.operator) {
		case "is": return regionMatch("is", f.values);
		case "is_not": return negate(regionMatch("is", f.values));
		case "contains": return regionMatch("contains", f.values);
		case "does_not_contain": return negate(regionMatch("contains", f.values));
		case "is_set": return negate(regionMatch("is", [""]));
		case "is_not_set": return regionMatch("is", [""]);
	}
}

/**
 * Stats v2 form of stored report filters, so `["is","segment",[id]]` composes with Stats queries
 * and counts what the dashboard counts. Throws 404 for a deleted goal and 400 when a goal shares
 * its name with a goal outside the filter, because Stats selects goals by name.
 */
export function reportFiltersToStats(filters: ReportFilter[], goals: GoalDefinition[]): StatsFilter[] {
	return filters.flatMap((f): StatsFilter[] => {
		if (f.dimension === "goal") {
			const selected = f.values.map((id) => goals.find((g) => g.id === id));
			if (selected.some((g) => g === undefined)) throw new HttpError(404, "A goal in this segment was deleted; edit the segment");
			const names = new Set(selected.map((g) => g!.name));
			if (goals.some((g) => names.has(g.name) && !f.values.includes(g.id)))
				throw new HttpError(400, "A goal in this segment has the same name as another goal; rename one of them to use the segment through the Stats API");
			return [["is", "event:goal", [...names]]];
		}
		if (f.dimension === "region") return [regionToStats(f)];
		const property = f.dimension.startsWith("prop:");
		const dimension = property ? (`event:props:${f.dimension.slice(5)}` as StatsDimension) : statsDimensionOf[f.dimension]!;
		// Stats expressions coalesce missing properties to "(none)" and missing visit fields to "".
		const missing = property ? "(none)" : "";
		if (f.operator === "is_set") return [["is_not", dimension, [missing]]];
		if (f.operator === "is_not_set") return [["is", dimension, [missing]]];
		const values = dimension === "visit:source" ? f.values.map((v) => (v === "" ? "Direct / None" : v)) : f.values;
		const op = f.operator === "does_not_contain" ? "contains_not" : f.operator;
		// The dashboard's negative property filters skip events without the property (NULL); in Stats
		// those read as "(none)", so exclude them explicitly.
		if (property && (op === "is_not" || op === "contains_not")) return [[op, dimension, values], ["is_not", dimension, [missing]]];
		return [[op, dimension, values]];
	});
}

/** Expands top-level Stats v2 `["is","segment",[id]]` nodes into the segment's filters (AND). */
export function expandStatsSegmentFilters(input: unknown, resolve: (id: string) => StatsFilter[]): unknown {
	if (!Array.isArray(input)) return input;
	const isSegment = (f: unknown) => Array.isArray(f) && f[1] === "segment";
	// Walks logical nodes only; leaf value lists are data and may contain the word "segment".
	const nested = (f: unknown, depth = 0): boolean => {
		if (!Array.isArray(f) || depth > 8) return false;
		if (f[0] === "and" || f[0] === "or") return Array.isArray(f[1]) && f[1].some((x) => isSegment(x) || nested(x, depth + 1));
		if (f[0] === "not" || f[0] === "has_done" || f[0] === "has_not_done") return isSegment(f[1]) || nested(f[1], depth + 1);
		return false;
	};
	return input.flatMap((f) => {
		if (!isSegment(f)) {
			if (nested(f)) throw new HttpError(400, "Segment filters are only supported at the top level of filters");
			return [f];
		}
		const [op, , clauses] = f as unknown[];
		if (op !== "is" || (f as unknown[]).length !== 3) throw new HttpError(400, "Segment filters use [\"is\", \"segment\", [id]]");
		if (!Array.isArray(clauses) || clauses.length !== 1 || typeof clauses[0] !== "string" || !clauses[0] || clauses[0].length > 200)
			throw new HttpError(400, "A segment filter takes exactly one segment ID");
		return resolve(clauses[0]);
	});
}
