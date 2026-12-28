import type { DuckDBValue } from "@duckdb/node-api";
import {
	ERROR_EVENT_NAME, WEB_VITALS_EVENT_NAME, validDimension, HttpError, zoneOffsetSegments, type GoalDefinition,
	type ReportDimension,
	type ReportFilter,
	type ReportRequest,
} from "@evumi/shared";
import { goalSQL } from './goal-sql';
const sqlList = (values: readonly string[]) =>
	values.map((v) => `'${v.replaceAll("'", "''")}'`).join(",");
export const SESSION_WINDOW_MS = 1_800_000;
export const DIAGNOSTIC_EVENT_NAMES = [ERROR_EVENT_NAME, WEB_VITALS_EVENT_NAME] as const;
export const NON_TRAFFIC_EVENT_NAMES = ["engagement", ERROR_EVENT_NAME, WEB_VITALS_EVENT_NAME] as const;
export const excludeDiagnosticSQL = (alias?: string) =>
	`${alias ? `${alias}.` : ""}name NOT IN (${sqlList(DIAGNOSTIC_EVENT_NAMES)})`;
export const excludeNonTrafficSQL = (alias?: string) =>
	`${alias ? `${alias}.` : ""}name NOT IN (${sqlList(NON_TRAFFIC_EVENT_NAMES)})`;
const normalizedSourceSQL =
	"CASE WHEN starts_with(lower(e.source),'www.') THEN substr(lower(e.source),5) ELSE lower(e.source) END";
const organicSearchSources = [
	"google", "google.com", "google.co.uk", "google.co.jp", "google.de", "google.fr",
	"google.ca", "google.com.au", "google.co.in", "google.com.hk", "google.com.tw",
	"google.cn", "google.com.sg", "google.co.kr", "google.es", "google.it", "google.com.br",
	"bing", "bing.com", "bing.cn", "cn.bing.com",
	"duckduckgo", "duckduckgo.com",
	"baidu", "baidu.com", "m.baidu.com",
	"yahoo", "yahoo!", "yahoo.com", "search.yahoo.com",
	"yandex", "yandex.ru", "yandex.com", "ya.ru",
	"brave", "search.brave.com", "brave.com",
	"ecosia", "ecosia.org",
	"qwant", "qwant.com",
	"sogou", "sogou.com", "m.sogou.com",
	"so.com", "m.so.com",
	"naver", "naver.com", "search.naver.com",
	"daum", "daum.net", "search.daum.net",
	"seznam", "seznam.cz", "search.seznam.cz",
	"startpage", "startpage.com",
	"kagi", "kagi.com",
] as const;
const organicSocialSources = [
	"facebook", "facebook.com", "fb.com", "m.facebook.com", "l.facebook.com",
	"instagram", "instagram.com", "l.instagram.com",
	"twitter", "twitter.com", "mobile.twitter.com", "x", "x.com", "t.co",
	"linkedin", "linkedin.com", "lnkd.in",
	"reddit", "reddit.com", "old.reddit.com", "out.reddit.com",
	"youtube", "youtube.com", "m.youtube.com", "youtu.be",
	"tiktok", "tiktok.com",
	"threads", "threads.net",
	"bluesky", "bsky.app",
	"mastodon", "mastodon.social",
	"pinterest", "pinterest.com", "pin.it",
	"xiaohongshu", "xiaohongshu.com", "xhslink.com",
	"weibo", "weibo.com", "weibo.cn", "m.weibo.cn",
	"zhihu", "zhihu.com", "link.zhihu.com",
	"bilibili", "bilibili.com", "b23.tv",
	"douyin", "douyin.com",
	"hacker news", "hackernews", "news.ycombinator.com",
	"v2ex", "v2ex.com",
	"telegram", "t.me", "telegram.org", "web.telegram.org",
	"discord", "discord.com", "discord.gg",
	"wechat", "weixin.qq.com", "weixin110.qq.com",
] as const;
const aiAssistantSources = [
	"chatgpt", "chatgpt.com", "chat.openai.com", "openai", "openai.com",
	"claude", "claude.ai",
	"perplexity", "perplexity.ai",
	"gemini", "gemini.google.com", "bard.google.com",
	"copilot", "copilot.microsoft.com",
	"deepseek", "deepseek.com", "chat.deepseek.com",
	"doubao", "doubao.com", "豆包",
	"kimi", "kimi.moonshot.cn", "kimi.ai",
	"yuanbao", "yuanbao.tencent.com",
	"yiyan.baidu.com",
	"tongyi.aliyun.com", "qianwen.aliyun.com",
	"poe", "poe.com",
	"grok", "grok.com", "x.ai",
	"mistral", "chat.mistral.ai", "mistral.ai",
	"you.com",
	"phind", "phind.com",
	"meta ai", "meta.ai",
] as const;
const fields: Record<string, string> = {
	source: "e.source",
	referrer: "regexp_replace(regexp_replace(e.referrer,'^https?://',''),'^www\\.','')",
	page: "e.pathname",
	entry_page: "s.entry_page",
	exit_page: "s.exit_page",
	event: "e.name",
	hostname: "e.hostname",
	browser: "e.browser",
	browser_version: "CASE WHEN coalesce(e.browser,'')='' THEN '' WHEN coalesce(e.browser_version,'')='' THEN e.browser ELSE e.browser || ' ' || e.browser_version END",
	os: "e.os",
	os_version: "CASE WHEN coalesce(e.os,'')='' THEN '' WHEN coalesce(e.os_version,'')='' THEN e.os ELSE e.os || ' ' || e.os_version END",
	device: "e.device",
	country: "e.country",
	region: "e.region",
	city: "e.city",
	utm_source: "e.utm_source",
	utm_medium: "e.utm_medium",
	utm_campaign: "e.utm_campaign",
	utm_content: "e.utm_content",
	utm_term: "e.utm_term",
	channel: `CASE WHEN lower(e.utm_medium) IN ('cpc','ppc','paidsearch','paid-search') THEN 'Paid Search' WHEN lower(e.utm_medium) IN ('paid-social','paidsocial') THEN 'Paid Social' WHEN lower(e.utm_medium) IN ('email','newsletter') THEN 'Email' WHEN lower(e.utm_medium) IN ('display','banner','cpm') THEN 'Display' WHEN ${normalizedSourceSQL} IN (${sqlList(organicSearchSources)}) THEN 'Organic Search' WHEN ${normalizedSourceSQL} IN (${sqlList(organicSocialSources)}) THEN 'Organic Social' WHEN ${normalizedSourceSQL} IN (${sqlList(aiAssistantSources)}) THEN 'AI Assistants' WHEN e.source='' THEN 'Direct' ELSE 'Referral' END`,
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

const paidSearchMediums = new Set(["cpc", "ppc", "paidsearch", "paid-search"]);
const paidSocialMediums = new Set(["paid-social", "paidsocial"]);
const emailMediums = new Set(["email", "newsletter"]);
const displayMediums = new Set(["display", "banner", "cpm"]);
const organicSearchSet = new Set<string>(organicSearchSources);
const organicSocialSet = new Set<string>(organicSocialSources);
const aiAssistantSet = new Set<string>(aiAssistantSources);

/** O(1) JS equivalent of `channelFallbackSQL`, persisted at ingest so channel breakdowns avoid 117-domain SQL CASE scans. */
export function classifyAcquisitionChannel(
	utmMedium: string | null | undefined,
	source: string | null | undefined,
): string {
	const medium = (utmMedium ?? "").toLowerCase();
	if (medium) {
		if (paidSearchMediums.has(medium)) return "Paid Search";
		if (paidSocialMediums.has(medium)) return "Paid Social";
		if (emailMediums.has(medium)) return "Email";
		if (displayMediums.has(medium)) return "Display";
	}
	const rawSource = source ?? "";
	if (!rawSource) return "Direct";
	const lower = rawSource.toLowerCase();
	const normalized = lower.startsWith("www.") ? lower.slice(4) : lower;
	if (organicSearchSet.has(normalized)) return "Organic Search";
	if (organicSocialSet.has(normalized)) return "Organic Social";
	if (aiAssistantSet.has(normalized)) return "AI Assistants";
	return "Referral";
}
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
    sql: `(${excludeNonTrafficSQL('e')}${group === 'page' ? ' AND s.entry_page=e.pathname' : ''}${pages.sql})`,
    values: pages.values,
  };
}
/** Aggregate precedence never removes raw events from timelines or funnels. */
export function nativePrecedenceSQL(db: string, alias = 'e') {
  return ` AND NOT (${alias}.source_id='native' AND EXISTS (SELECT 1 FROM ${db}.import_native_precedence p WHERE p.site_id=${alias}.site_id AND ${alias}.received_at>=p.start_at AND ${alias}.received_at<p.end_at))`;
}
export function dimensionNeedsSessions(dimension: ReportDimension): boolean {
	return dimension === "entry_page" || dimension === "exit_page";
}
export function filtersNeedSessions(filters: ReportFilter[] = []): boolean {
	return filters.some((f) => dimensionNeedsSessions(f.dimension));
}
export type ReportTableSources = {
	events?: string;
	sessions?: string;
};
export function reportScope(
	q: ReportRequest,
	db: string,
	includeEngagement = false,
	aggregate = false,
	joinSessions = true,
	strictSessions = false,
	includeDiagnostic = false,
	skipNativePrecedence = false,
	tableSources?: ReportTableSources,
) {
	const filters = filterSQL(q.filters, field, q.goalDefinitions);
	const scrollFilter = q.filters?.some(
		(f) =>
			f.dimension === "goal" &&
			f.values.some((id) =>
				q.goalDefinitions?.some((g) => g.id === id && g.scrollThreshold !== undefined),
			),
	);
	const requireSession = strictSessions || filtersNeedSessions(q.filters);
	const withSessions = joinSessions || requireSession;
	// Attached payment webhooks and diagnostic events can sit up to ±SESSION_WINDOW_MS outside
	// their session's [started_at, last_at], so widen session lookup bounds across range edges.
	const sessionStart = BigInt(q.start - SESSION_WINDOW_MS);
	const sessionEnd = BigInt(q.end + SESSION_WINDOW_MS);
	const eventsSource = tableSources?.events ?? `${db}.events`;
	const sessionsSource = tableSources?.sessions ?? `${db}.sessions`;
	const sessionJoin = !withSessions
		? ""
		: requireSession
			? ` JOIN ${sessionsSource} s ON e.session_id=s.id`
			: ` LEFT JOIN ${sessionsSource} s ON e.session_id=s.id AND s.id!='' AND s.site_id=? AND s.last_at>=? AND s.started_at<?`;
	const sessionWhere = !withSessions
		? ""
		: requireSession
			? " AND s.site_id=? AND s.last_at>=? AND s.started_at<?"
			: " AND (e.session_id='' OR s.id IS NOT NULL)";
	const eventFilter = includeDiagnostic
		? includeEngagement || scrollFilter
			? "true"
			: "e.name!='engagement'"
		: includeEngagement || scrollFilter
			? excludeDiagnosticSQL("e")
			: excludeNonTrafficSQL("e");
	return {
		from: `FROM ${eventsSource} e${sessionJoin} WHERE e.site_id=? AND e.received_at>=? AND e.received_at<?${sessionWhere} AND ${eventFilter}${q.includeImported === false ? " AND e.source_id='native'" : aggregate && !skipNativePrecedence ? nativePrecedenceSQL(db) : ""}${filters.sql}`,
		values: [
			...(withSessions && !requireSession ? [q.siteId, sessionStart, sessionEnd] : []),
			q.siteId,
			BigInt(q.start),
			BigInt(q.end),
			...(withSessions && requireSession ? [q.siteId, sessionStart, sessionEnd] : []),
			...filters.values,
		] as DuckDBValue[],
	};
}
