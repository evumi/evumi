import type { HistoryCoverage } from './history';
import type { ReportingRevenueTotal, RevenueCurrencyTotal } from './revenue';
import { HttpError, object } from "./index";
export const dimensions = [
	"source",
	"channel",
	"referrer",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_content",
	"utm_term",
	"page",
	"entry_page",
	"exit_page",
	"hostname",
	"browser",
	"browser_version",
	"os",
	"os_version",
	"device",
	"country",
	"region",
	"city",
	"event",
] as const;
export type ReportDimension = (typeof dimensions)[number] | `prop:${string}` | "goal";
export const breakdownSorts = ["name", "visitors", "bounceRate", "visitDuration"] as const;
export type BreakdownOrder = { sort: (typeof breakdownSorts)[number]; direction: "asc" | "desc" };
export function hasBreakdownSessionMetrics(dimension: ReportDimension) {
	return dimension !== "event" && dimension !== "goal" && !dimension.startsWith("prop:");
}
export function validBreakdownOrder(dimension: ReportDimension, input: { sort?: unknown; direction?: unknown } = {}): BreakdownOrder {
	const sort = input.sort ?? "visitors", direction = input.direction ?? "desc";
	if (!breakdownSorts.includes(sort as BreakdownOrder["sort"]) || !["asc", "desc"].includes(direction as string) ||
		(!hasBreakdownSessionMetrics(dimension) && ["bounceRate", "visitDuration"].includes(sort as string)))
		throw new HttpError(400, "Invalid breakdown sort");
	return { sort, direction } as BreakdownOrder;
}
export type ReportFilter = {
	dimension: ReportDimension;
	operator:
		| "is"
		| "is_not"
		| "contains"
		| "does_not_contain"
		| "is_set"
		| "is_not_set";
	values: string[];
};
export function validDimension(value: unknown): ReportDimension {
	if (
		typeof value !== "string" ||
		!(
			value === "goal" || dimensions.includes(value as (typeof dimensions)[number]) ||
			(value.startsWith("prop:") && value.length > 5 && value.length <= 205)
		)
	)
		throw new HttpError(400, "Invalid report dimension");
	return value as ReportDimension;
}
export function validFilters(input: unknown): ReportFilter[] {
	if (input === undefined) return [];
	if (!Array.isArray(input) || input.length > 12)
		throw new HttpError(400, "At most 12 filters are supported");
	return input.map((raw) => {
		const f = object(raw),
			dimension = validDimension(f.dimension);
		const operator = String(f.operator) as ReportFilter["operator"];
		if (
			![
				"is",
				"is_not",
				"contains",
				"does_not_contain",
				"is_set",
				"is_not_set",
			].includes(operator)
		)
			throw new HttpError(400, "Invalid filter operator");
		if (
			!Array.isArray(f.values) ||
			f.values.length > 20 ||
			(!operator.endsWith("set") && !f.values.length) ||
			f.values.some((v) => typeof v !== "string" || v.length > 2000)
		)
			throw new HttpError(400, "Invalid filter values");
		if(dimension === "goal" && operator !== "is") throw new HttpError(400,"Goal filters use is");
		return { dimension, operator, values: f.values as string[] };
	});
}
export type DimensionReport = {
 history?: HistoryCoverage;
	rows: {
		name: string;
		missing?: boolean;
		visitors: number | null;
		events: number | null;
		pageviews: number | null;
		/** Session-weighted metrics; null when imported history lacks the required counts. */
		bounceRate?: number | null;
		visitDuration?: number | null;
		/** Page rows only: average max scroll depth (0–100) and engagement time (seconds) across engaged sessions. */
		scrollDepth?: number | null;
		timeOnPage?: number | null;
		/** City rows only: most frequent country and approximate (0.1°) coordinates, when known. */
		country?: string;
		latitude?: number;
		longitude?: number;
		/** Per-currency attributed revenue when matching revenue events exist. */
		revenue?: RevenueCurrencyTotal[];
		/** Converted total when a reporting currency and complete fixed rates are configured. */
		reportingRevenue?: ReportingRevenueTotal;
	}[];
	totalVisitors: number | null;
	hasMore: boolean;
	dimension: ReportDimension;
};
