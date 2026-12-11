import { HttpError, object, type Site } from "./index";
import { validDimension, type ReportDimension } from "./reports";
import { validDashboardFilters, type DashboardFilter } from "./segments";

/**
 * Boards: team-scoped pages that arrange widgets. Each widget shows one existing report of one
 * of the team's sites; the board only stores which report, never a query. Every limit below is
 * enforced on the server through validBoardDefinition().
 */
export const boardLimits = {
	/** Shared boards per team. */
	teamBoards: 100,
	/** Personal boards per member of a team. */
	personalBoards: 20,
	widgets: 30,
	nameLength: 100,
	titleLength: 100,
	noteLength: 2000,
	/** UTF-8 bytes of the stored definition. */
	definitionBytes: 64 * 1024,
} as const;

export const boardVisibilities = ["personal", "team"] as const;
export type BoardVisibility = (typeof boardVisibilities)[number];

export const boardWidgetKinds = ["metric", "timeseries", "breakdown", "funnel", "retention", "realtime", "note"] as const;
export type BoardWidgetKind = (typeof boardWidgetKinds)[number];

export const boardMetrics = ["visitors", "visits", "pageviews", "viewsPerVisit", "bounceRate", "visitDuration"] as const;
export type BoardMetric = (typeof boardMetrics)[number];

/** Columns a widget spans on the 12-column grid; phones always use one column. */
export const boardWidths = [3, 4, 6, 8, 12] as const;
export type BoardWidth = (typeof boardWidths)[number];
export const boardHeights = ["s", "m", "l"] as const;
export type BoardHeight = (typeof boardHeights)[number];

/** Preset ranges a board can open with. A custom range lives in the URL, never in the board. */
export const boardPeriods = ["today", "yesterday", "realtime", "24h", "7d", "28d", "91d", "month", "lastmonth", "year", "12mo", "all"] as const;
export type BoardPeriod = (typeof boardPeriods)[number];
export const boardComparisons = ["previous_period", "previous_year"] as const;
export type BoardRange = { period: BoardPeriod; comparison?: (typeof boardComparisons)[number]; matchDayOfWeek?: boolean };

export const boardBreakdownLimits = { min: 3, max: 25, default: 9 } as const;

type WidgetBase = { id: string; title: string; w: BoardWidth; h: BoardHeight };
type SiteWidgetBase = WidgetBase & { siteId: string; filters: DashboardFilter[] };
export type BoardMetricWidget = SiteWidgetBase & { kind: "metric"; metric: BoardMetric };
export type BoardTimeseriesWidget = SiteWidgetBase & { kind: "timeseries"; metrics: BoardMetric[] };
export type BoardBreakdownWidget = SiteWidgetBase & { kind: "breakdown"; dimension: ReportDimension; limit: number };
export type BoardFunnelWidget = SiteWidgetBase & { kind: "funnel"; funnelId: string };
export type BoardRetentionWidget = SiteWidgetBase & { kind: "retention" };
export type BoardRealtimeWidget = SiteWidgetBase & { kind: "realtime" };
export type BoardNoteWidget = WidgetBase & { kind: "note"; text: string };
export type BoardSiteWidget =
	| BoardMetricWidget | BoardTimeseriesWidget | BoardBreakdownWidget
	| BoardFunnelWidget | BoardRetentionWidget | BoardRealtimeWidget;
export type BoardWidget = BoardSiteWidget | BoardNoteWidget;

export type BoardDefinition = { range: BoardRange; widgets: BoardWidget[] };

export type BoardSummary = {
	id: string;
	teamId: string;
	name: string;
	visibility: BoardVisibility;
	/** Who created the board; null once that account is gone. */
	createdBy: string | null;
	createdByName: string | null;
	createdAt: number;
	updatedAt: number;
	version: number;
	widgetCount: number;
	/** Whether the reader may rename, change, share or delete it. */
	canEdit: boolean;
};

/** Why a widget's site cannot be shown to this reader. Neither state carries the site's name. */
export type BoardSiteState = "removed" | "no_access";

export type Board = BoardSummary & {
	definition: BoardDefinition;
	/** The widgets' sites this reader may open, with the same fields the site list returns. */
	sites: Site[];
	/** Sites referenced by widgets that the reader cannot open, keyed by site ID. */
	unavailableSites: Record<string, BoardSiteState>;
};

export const defaultBoardRange: BoardRange = { period: "28d" };
export const emptyBoardDefinition = (): BoardDefinition => ({ range: { ...defaultBoardRange }, widgets: [] });

export const isBoardSiteWidget = (widget: BoardWidget): widget is BoardSiteWidget => widget.kind !== "note";

const controlCharacters = /[\u0000-\u001f\u007f]/;
/** Notes keep line breaks and tabs; every other control character is refused. */
const noteControlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function validBoardName(value: unknown): string {
	const name = typeof value === "string" ? value.trim() : "";
	if (!name || name.length > boardLimits.nameLength || controlCharacters.test(name))
		throw new HttpError(400, `Board names must be 1–${boardLimits.nameLength} characters`);
	return name;
}

export function validBoardVisibility(value: unknown): BoardVisibility {
	if (!boardVisibilities.includes(value as BoardVisibility)) throw new HttpError(400, "Board visibility must be personal or team");
	return value as BoardVisibility;
}

export function validBoardRange(value: unknown): BoardRange {
	if (value === undefined) return { ...defaultBoardRange };
	const input = object(value);
	if (!boardPeriods.includes(input.period as BoardPeriod)) throw new HttpError(400, "Invalid board date range");
	const period = input.period as BoardPeriod;
	if (input.comparison !== undefined && !boardComparisons.includes(input.comparison as BoardRange["comparison"] & string))
		throw new HttpError(400, "Invalid board comparison");
	// Realtime has no comparison, as on the site dashboard.
	const comparison = period === "realtime" ? undefined : input.comparison as BoardRange["comparison"];
	if (input.matchDayOfWeek !== undefined && typeof input.matchDayOfWeek !== "boolean") throw new HttpError(400, "Invalid board comparison");
	return { period, ...(comparison ? { comparison } : {}), ...(comparison && input.matchDayOfWeek === true ? { matchDayOfWeek: true } : {}) };
}

function validMetric(value: unknown): BoardMetric {
	if (!boardMetrics.includes(value as BoardMetric)) throw new HttpError(400, "Invalid widget metric");
	return value as BoardMetric;
}

function validId(value: unknown, name: string, max: number): string {
	if (typeof value !== "string" || !new RegExp(`^[A-Za-z0-9_-]{1,${max}}$`).test(value)) throw new HttpError(400, `Invalid ${name}`);
	return value;
}

function validWidget(raw: unknown): BoardWidget {
	const input = object(raw);
	if (!boardWidgetKinds.includes(input.kind as BoardWidgetKind)) throw new HttpError(400, "Invalid widget kind");
	const kind = input.kind as BoardWidgetKind;
	const title = input.title === undefined ? "" : input.title;
	if (typeof title !== "string" || title.length > boardLimits.titleLength || controlCharacters.test(title))
		throw new HttpError(400, `Widget titles are at most ${boardLimits.titleLength} characters`);
	if (!boardWidths.includes(input.w as BoardWidth) || !boardHeights.includes(input.h as BoardHeight)) throw new HttpError(400, "Invalid widget size");
	const base: WidgetBase = { id: validId(input.id, "widget ID", 40), title: title.trim(), w: input.w as BoardWidth, h: input.h as BoardHeight };
	if (kind === "note") {
		if (typeof input.text !== "string" || input.text.length > boardLimits.noteLength || noteControlCharacters.test(input.text))
			throw new HttpError(400, `Notes are at most ${boardLimits.noteLength} characters of plain text`);
		return { ...base, kind, text: input.text };
	}
	const site: SiteWidgetBase = { ...base, siteId: validId(input.siteId, "widget site", 64), filters: validDashboardFilters(input.filters ?? []) };
	switch (kind) {
		case "metric":
			return { ...site, kind, metric: validMetric(input.metric) };
		case "timeseries": {
			if (!Array.isArray(input.metrics) || input.metrics.length < 1 || input.metrics.length > 2) throw new HttpError(400, "A time series shows one or two metrics");
			const metrics = input.metrics.map(validMetric);
			if (new Set(metrics).size !== metrics.length) throw new HttpError(400, "A time series shows each metric once");
			return { ...site, kind, metrics };
		}
		case "breakdown": {
			const dimension = validDimension(input.dimension);
			if (dimension === "goal") throw new HttpError(400, "Goals are filters, not a breakdown dimension");
			const limit = input.limit ?? boardBreakdownLimits.default;
			if (!Number.isSafeInteger(limit) || (limit as number) < boardBreakdownLimits.min || (limit as number) > boardBreakdownLimits.max)
				throw new HttpError(400, `A breakdown shows ${boardBreakdownLimits.min}–${boardBreakdownLimits.max} rows`);
			return { ...site, kind, dimension, limit: limit as number };
		}
		case "funnel":
			return { ...site, kind, funnelId: validId(input.funnelId, "funnel", 64) };
		default:
			return { ...site, kind };
	}
}

/** The stored form of a board: a default range and its widgets, in display order. */
export function validBoardDefinition(value: unknown, prepareWidget?: (raw: unknown) => unknown): BoardDefinition {
	const input = object(value);
	for (const key of Object.keys(input))
		if (key !== "range" && key !== "widgets") throw new HttpError(400, `Unknown board field: ${key.slice(0, 40)}`);
	if (!Array.isArray(input.widgets) || input.widgets.length > boardLimits.widgets)
		throw new HttpError(400, `A board holds at most ${boardLimits.widgets} widgets`);
	const rawWidgets = prepareWidget ? input.widgets.map(prepareWidget) : input.widgets;
	const definition: BoardDefinition = { range: validBoardRange(input.range), widgets: rawWidgets.map(validWidget) };
	if (new Set(definition.widgets.map((widget) => widget.id)).size !== definition.widgets.length)
		throw new HttpError(400, "Widget IDs must be unique within a board");
	if (new TextEncoder().encode(JSON.stringify(definition)).length > boardLimits.definitionBytes)
		throw new HttpError(400, "This board is too large; remove widgets, filters or notes");
	return definition;
}

/** Fields a create or update request may carry. `partial` is an update: only what is sent changes. */
export function validBoardInput(input: unknown, partial = false): { name?: string; visibility?: BoardVisibility; definition?: BoardDefinition; version?: number } {
	const v = object(input);
	for (const key of Object.keys(v))
		if (!["name", "visibility", "definition", "version"].includes(key)) throw new HttpError(400, `Unknown board field: ${key.slice(0, 40)}`);
	if (!partial && v.name === undefined) throw new HttpError(400, "A board needs a name");
	if (partial && (!Number.isSafeInteger(v.version) || (v.version as number) < 1)) throw new HttpError(400, "Send the board version you loaded");
	return {
		...(v.name === undefined ? {} : { name: validBoardName(v.name) }),
		...(v.visibility === undefined ? partial ? {} : { visibility: "personal" as const } : { visibility: validBoardVisibility(v.visibility) }),
		...(v.definition === undefined ? partial ? {} : { definition: emptyBoardDefinition() } : { definition: validBoardDefinition(v.definition) }),
		...(partial ? { version: v.version as number } : {}),
	};
}

/** Segment IDs a widget's filters refer to. */
export function boardWidgetSegments(widget: BoardWidget): string[] {
	return isBoardSiteWidget(widget) ? widget.filters.filter((f) => f.dimension === "segment").flatMap((f) => f.values) : [];
}
