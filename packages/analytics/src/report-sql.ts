import type { DuckDBValue } from "@duckdb/node-api";
import {
	validDimension, HttpError, zoneOffsetSegments, type GoalDefinition,
	type ReportDimension,
	type ReportFilter,
	type ReportRequest,
} from "@evumi/shared";
import { goalSQL } from './goal-sql';
const fields: Record<string, string> = {
	source: "e.source",
	page: "e.pathname",
	entry_page: "s.entry_page",
	exit_page: "s.exit_page",
	event: "e.name",
	hostname: "e.hostname",
	browser: "e.browser",
	os: "e.os",
	device: "e.device",
	country: "e.country",
	region: "e.region",
	city: "e.city",
	utm_source: "e.utm_source",
	utm_medium: "e.utm_medium",
	utm_campaign: "e.utm_campaign",
	utm_content: "e.utm_content",
	utm_term: "e.utm_term",
	channel: `CASE WHEN lower(e.utm_medium) IN ('cpc','ppc','paidsearch','paid-search') THEN 'Paid Search' WHEN lower(e.utm_medium) IN ('paid-social','paidsocial') THEN 'Paid Social' WHEN lower(e.utm_medium) IN ('email','newsletter') THEN 'Email' WHEN lower(e.utm_medium) IN ('display','banner','cpm') THEN 'Display' WHEN lower(e.source) IN ('google','google.com','bing','bing.com','duckduckgo','duckduckgo.com','baidu.com','yahoo.com') THEN 'Organic Search' WHEN lower(e.source) IN ('facebook.com','instagram.com','twitter.com','x.com','linkedin.com','t.co') THEN 'Organic Social' WHEN e.source='' THEN 'Direct' ELSE 'Referral' END`,
};
/** Recently used offset segments; one request resolves the same range several times. */
const offsetCache = new Map<string, Array<[number, number]>>();
/**
 * Local wall-clock TIMESTAMP of an epoch-ms column, equal to
 * timezone(tz, to_timestamp(column/1000.0)) for instants in [start, end].
 * DuckDB's ICU timezone() runs per row and costs several times the scan, so the
 * offsets are resolved here and inlined as integer literals (never client input).
 */
export function localTimestampSQL(column: string, start: number, end: number, timezone: string) {
	const key = `${start}:${end}:${timezone}`;
	let segments = offsetCache.get(key);
	if (segments) offsetCache.delete(key);
	// One day of margin keeps rows at the range edges on the right offset.
	else segments = zoneOffsetSegments(start - 86_400_000, end + 86_400_000, timezone);
	offsetCache.set(key, segments);
	if (offsetCache.size > 64) offsetCache.delete(offsetCache.keys().next().value!);
	const shift = segments.length === 1 ? String(segments[0]![1])
		: `CASE ${segments.slice(1).reverse().map(([at, ms]) => `WHEN ${column}>=${at} THEN ${ms}`).join(" ")} ELSE ${segments[0]![1]} END`;
	return `make_timestamp((${column}+${shift})*1000)`;
}
export const channelFallbackSQL = fields.channel!;
fields.channel = `coalesce(nullif(e.acquisition_channel,''),${channelFallbackSQL})`;
export function field(dimension: ReportDimension): {
	sql: string;
	values: DuckDBValue[];
} {
	validDimension(dimension);
	if(dimension === "goal") throw new HttpError(400,"Goals are filters, not a breakdown dimension");
	if (dimension.startsWith("prop:"))
		return {
			sql: "json_extract_string(e.props, ?)",
			values: [
				"/" + dimension.slice(5).replaceAll("~", "~0").replaceAll("/", "~1"),
			],
		};
	return { sql: fields[dimension]!, values: [] };
}
export function filterSQL(filters: ReportFilter[] = [], resolve = field, goals:GoalDefinition[] = []) {
	const values: DuckDBValue[] = [];
	const predicates = filters.map((f) => {
    if(f.dimension==='goal') {
      const rules=f.values.map(id=>{const g=goals.find(g=>g.id===id);if(!g)throw new HttpError(400,'Goal filter is missing its rule');return goalSQL(g);});
      values.push(...rules.flatMap(r=>r.values));return rules.map(r=>'('+r.sql+')').join(' OR ');
    }
		const expression = resolve(f.dimension);
		if (f.operator === "is_set" || f.operator === "is_not_set") {
			values.push(...expression.values);
			return `${expression.sql} IS ${f.operator === "is_set" ? "NOT " : ""}NULL`;
		}
		const clauses = f.values.map((value) => {
			values.push(...expression.values, value);
			return f.operator.includes("contain")
				? `contains(${expression.sql}, ?)`
				: `${expression.sql} = ?`;
		});
		return `COALESCE(${["is_not", "does_not_contain"].includes(f.operator) ? "NOT " : ""}(${clauses.join(" OR ")}), false)`;
	});
	return {
		sql: predicates.length
			? ` AND ${predicates.map((p) => "(" + p + ")").join(" AND ")}`
			: "",
		values,
	};
}
/** Page bounce rate counts entrances, while other metrics still count every matching visit. */
export function bounceEligibility(q: ReportRequest, group?: ReportDimension) {
  const pages = filterSQL((q.filters || []).filter(f => f.dimension === 'page'), () => ({sql:'s.entry_page',values:[]}));
  return {
    sql: `(e.name!='engagement'${group === 'page' ? ' AND s.entry_page=e.pathname' : ''}${pages.sql})`,
    values: pages.values,
  };
}
/** Aggregate precedence never removes raw events from timelines or funnels. */
export function nativePrecedenceSQL(db: string, alias = 'e') {
  return ` AND NOT (${alias}.source_id='native' AND EXISTS (SELECT 1 FROM ${db}.import_native_precedence p WHERE p.site_id=${alias}.site_id AND ${alias}.received_at>=p.start_at AND ${alias}.received_at<p.end_at))`;
}
export function reportScope(q: ReportRequest, db: string, includeEngagement=false, aggregate=false) {
	const filters = filterSQL(q.filters,field,q.goalDefinitions);
  const scrollFilter=q.filters?.some(f=>f.dimension==='goal'&&f.values.some(id=>q.goalDefinitions?.some(g=>g.id===id&&g.scrollThreshold!==undefined)));
	return {
		from: `FROM ${db}.events e JOIN ${db}.sessions s ON e.session_id=s.id WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? ${includeEngagement||scrollFilter?'':"AND e.name!='engagement'"}${q.includeImported === false ? " AND e.source_id='native'" : aggregate ? nativePrecedenceSQL(db) : ''}${filters.sql}`,
		values: [
			q.siteId,
			BigInt(q.start),
			BigInt(q.end),
			...filters.values,
		] as DuckDBValue[],
	};
}
