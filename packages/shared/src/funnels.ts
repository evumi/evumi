import { HttpError, object, string } from "./index";
import { validOptionalCurrency, type ReportingRevenueTotal, type RevenueCurrencyTotal, type RevenueMetricValue } from "./revenue";
export type PropertyCondition =
	| { group: "and" | "or"; conditions: PropertyCondition[] }
	| {
			key: string;
			operator:
				| "eq"
				| "ne"
				| "contains"
				| "exists"
				| "missing"
				| "gt"
				| "gte"
				| "lt"
				| "lte";
			value?: string | number;
	  };
export type FunnelStep = {
	name: string;
	kind: "page" | "event";
	value: string;
	match: "exact" | "prefix" | "glob";
	scrollThreshold?: number;
	currency?: string;
	condition?: PropertyCondition;
};
export type FunnelDefinition = {
	steps: FunnelStep[];
	mode: "sequential" | "strict" | "flexible";
	windowMinutes: 0 | 5 | 15 | 30 | 60;
	counting: "sessions" | "visitors";
	crossSession?: boolean;
};
export type Funnel = {
	id: string;
	name: string;
	version: number;
	archived: boolean;
	definition: FunnelDefinition;
};
export type JourneyCoverage = { totalSessions: number; analyzedSessions: number; excludedAmbiguousSessions: number; timestampOnlySessions: number };
export type FunnelResult = {
	coverage?: JourneyCoverage;
	steps: {
		name: string;
		count: number;
		rate: number | null;
		continuation: number | null;
		dropped: number | null;
		revenue?: RevenueCurrencyTotal[];
		reportingRevenue?: ReportingRevenueTotal;
		revenuePerVisitor?: RevenueMetricValue[];
		reportingRevenuePerVisitor?: RevenueMetricValue;
	}[];
	medianSeconds: number | null;
	p90Seconds: number | null;
	pendingSessions: number;
	counting: FunnelDefinition["counting"];
	mode: FunnelDefinition["mode"];
	watermark: number | null;
};
export type ExplorePoint = { kind: "page" | "event"; value: string };
export type ExploreRequest = {
	direction: "forward" | "backward";
	path: ExplorePoint[];
};
export type ExploreResult = {
	coverage?: JourneyCoverage;
	rows: (ExplorePoint & { count: number })[];
	total: number;
	ended: number;
	hasMore: boolean;
};
export function validFunnel(raw: unknown): FunnelDefinition {
	const d = object(raw);
	if (
		!["sequential", "strict", "flexible"].includes(String(d.mode)) ||
		!["sessions", "visitors"].includes(String(d.counting)) ||
		![0, 5, 15, 30, 60].includes(Number(d.windowMinutes)) ||
		(d.crossSession !== undefined && typeof d.crossSession !== "boolean")
	)
		throw new HttpError(400, "Invalid funnel options");
	const crossSession = d.crossSession === true;
	if (crossSession && d.counting !== "visitors")
		throw new HttpError(400, "Cross-session funnels require visitor counting");
	if (!Array.isArray(d.steps) || d.steps.length < 2 || d.steps.length > 8)
		throw new HttpError(400, "A funnel needs 2–8 steps");
	let nodes = 0;
	function condition(raw: unknown, depth = 0): PropertyCondition {
		if (++nodes > 32 || depth > 4)
			throw new HttpError(400, "Too many property conditions");
		const c = object(raw);
		if (c.group !== undefined) {
			if (
				!["and", "or"].includes(String(c.group)) ||
				!Array.isArray(c.conditions) ||
				!c.conditions.length
			)
				throw new HttpError(400, "Invalid condition group");
			return {
				group: c.group as "and" | "or",
				conditions: c.conditions.map((x) => condition(x, depth + 1)),
			};
		}
		const key = string(c.key, "property name"),
			operator = c.operator as "eq";
		if (
			![
				"eq",
				"ne",
				"contains",
				"exists",
				"missing",
				"gt",
				"gte",
				"lt",
				"lte",
			].includes(operator)
		)
			throw new HttpError(400, "Invalid property operator");
		if (["exists", "missing"].includes(operator)) return { key, operator };
		if (["gt", "gte", "lt", "lte"].includes(operator)) {
			if (typeof c.value !== "number" || !Number.isFinite(c.value))
				throw new HttpError(400, "Numeric conditions require a finite number");
		} else if (typeof c.value !== "string" || c.value.length > 2000)
			throw new HttpError(400, "Invalid property value");
		return { key, operator, value: c.value as string | number };
	}
	return {
		mode: d.mode as FunnelDefinition["mode"],
		counting: d.counting as FunnelDefinition["counting"],
		windowMinutes: Number(d.windowMinutes) as FunnelDefinition["windowMinutes"],
		...(crossSession ? { crossSession: true } : {}),
		steps: d.steps.map((raw) => {
			const s = object(raw);
			if (
				!["page", "event"].includes(String(s.kind)) ||
				!["exact", "prefix", "glob"].includes(String(s.match)) ||
				(s.kind === "event" && s.match !== "exact")
			)
				throw new HttpError(400, "Invalid step type");
			const value = string(s.value, "step value", 2000);
			if (s.kind === "page" && !value.startsWith("/"))
				throw new HttpError(400, "Page paths must begin with /");
      if(s.scrollThreshold!==undefined&&(s.kind!=='page'||!Number.isInteger(s.scrollThreshold)||Number(s.scrollThreshold)<0||Number(s.scrollThreshold)>100))throw new HttpError(400,'Invalid scroll threshold');
			const currency = validOptionalCurrency(s.currency, "step currency");
			if (currency !== undefined && s.kind !== "event")
				throw new HttpError(400, "Step currency is only supported for event steps");
			return {
        ...(s.scrollThreshold!==undefined?{scrollThreshold:Number(s.scrollThreshold)}:{}),
				...(currency !== undefined ? { currency } : {}),
				name: string(s.name, "step name"),
				kind: s.kind as FunnelStep["kind"],
				value,
				match: s.match as FunnelStep["match"],
				...(s.condition ? { condition: condition(s.condition) } : {}),
			};
		}),
	};
}
export function validExplore(raw: unknown): ExploreRequest {
	const d = object(raw);
	if (
		!["forward", "backward"].includes(String(d.direction)) ||
		!Array.isArray(d.path) ||
		d.path.length > 7
	)
		throw new HttpError(400, "Invalid journey");
	return {
		direction: d.direction as ExploreRequest["direction"],
		path: d.path.map((raw) => {
			const p = object(raw);
			if (!["page", "event"].includes(String(p.kind)))
				throw new HttpError(400, "Invalid journey point");
			return {
				kind: p.kind as "page" | "event",
				value: string(p.value, "journey point", 2000),
			};
		}),
	};
}
