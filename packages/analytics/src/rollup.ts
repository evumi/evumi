import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { zoneOffsetSegments, type ReportDimension, type ReportFilter, type ReportRequest } from "@evumi/shared";
import { buildPrunedTableSources, type ColdTierMeta } from "./cold-tier";
import { SESSION_WINDOW_MS, channelFallbackSQL, excludeNonTrafficSQL } from "./report-sql";

type Row = Record<string, any>;

/** 4: version 3 marked every team as mixed when a visit spanned the release that began storing acquisition_channel. */
const ROLLUP_VERSION = 4;
export const MIN_SESSIONS_FOR_ROLLUP = 2_000;

export type RollupWatermark = {
	sessionCount: number;
	maxLastAt: number;
	eventCount: number;
	maxReceivedAt: number;
};

export type SessionRollupState = RollupWatermark & {
	ready: boolean;
	hasSessionless: boolean;
	hasNonNative: boolean;
	hasMixedAttr: boolean;
	hasMultiVisitor: boolean;
	hasOrphanedSessions: boolean;
};

export type RollupIngestDelta = {
	dirtyIds: string[];
	deletedIds: string[];
	/** Subset of `dirtyIds` that pre-existed in DuckDB before this batch (brand-new sessions skip DELETE). */
	existingDirtyIds?: string[];
	/** Pre-update minimum `last_at` among existing/deleted sessions, for zone-map pruning DELETEs. */
	minRemoveLastAt?: number;
	/** Pre-update maximum `last_at` among existing/deleted sessions, for zone-map pruning DELETEs. */
	maxRemoveLastAt?: number;
	/** Pre-update minimum `started_at` among existing/deleted sessions, for pruning `session_hour_splits` DELETEs. */
	minRemoveStartedAt?: number;
	minSessionTs: number;
	maxSessionTs: number;
	newSessionsDelta: number;
	maxBatchLastAt: number;
	insertedEventsCount: number;
	maxEventTs: number;
	hasSessionlessInBatch: boolean;
};

/** Dimensions that are functionally determined per session and stored flat on `rollup.session_facts`. */
export const ROLLUP_SESSION_DIMENSIONS = new Set<ReportDimension>([
	"source",
	"channel",
	"referrer",
	"entry_page",
	"exit_page",
	"browser",
	"browser_version",
	"os",
	"os_version",
	"device",
	"country",
	"region",
	"city",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_content",
	"utm_term",
]);

const rollupFieldSQL: Record<string, string> = {
	source: "sf.source",
	referrer: "regexp_replace(regexp_replace(sf.referrer,'^https?://',''),'^www\\.','')",
	entry_page: "sf.entry_page",
	exit_page: "sf.exit_page",
	browser: "sf.browser",
	browser_version: "CASE WHEN coalesce(sf.browser,'')='' THEN '' WHEN coalesce(sf.browser_version,'')='' THEN sf.browser ELSE sf.browser || ' ' || sf.browser_version END",
	os: "sf.os",
	os_version: "CASE WHEN coalesce(sf.os,'')='' THEN '' WHEN coalesce(sf.os_version,'')='' THEN sf.os ELSE sf.os || ' ' || sf.os_version END",
	device: "sf.device",
	country: "sf.country",
	region: "sf.region",
	city: "sf.city",
	utm_source: "sf.utm_source",
	utm_medium: "sf.utm_medium",
	utm_campaign: "sf.utm_campaign",
	utm_content: "sf.utm_content",
	utm_term: "sf.utm_term",
	channel: `coalesce(nullif(sf.acquisition_channel,''),${channelFallbackSQL.replaceAll(/\be\./g, "sf.")})`,
};

export function rollupFieldExpr(dimension: ReportDimension): string {
	return rollupFieldSQL[dimension]!;
}

export function rollupFilterSQL(filters: ReportFilter[] = []): { sql: string; values: DuckDBValue[] } {
	const values: DuckDBValue[] = [];
	const predicates = filters.map((f) => {
		const expr = rollupFieldExpr(f.dimension);
		if (f.operator === "is_set" || f.operator === "is_not_set") {
			return `${expr} IS ${f.operator === "is_set" ? "NOT " : ""}NULL`;
		}
		const clauses = f.values.map((value) => {
			values.push(value);
			return f.operator.includes("contain") ? `contains(${expr}, ?)` : `${expr} = ?`;
		});
		return `COALESCE(${["is_not", "does_not_contain"].includes(f.operator) ? "NOT " : ""}(${clauses.join(" OR ")}), false)`;
	});
	return {
		sql: predicates.length ? ` AND ${predicates.map((p) => "(" + p + ")").join(" AND ")}` : "",
		values,
	};
}

/**
 * Checks whether a report request can be answered 100% identically from `rollup.session_facts`
 * (plus `rollup.session_hour_splits` and at most two tiny range-boundary slices).
 */
export function canUseSessionRollup(
	q: ReportRequest,
	rollup: SessionRollupState | undefined,
	hasRevenue: boolean,
	hasImports: boolean,
	dimension?: ReportDimension,
	needsBuckets = !dimension,
): boolean {
	if (!rollup?.ready || rollup.hasSessionless || rollup.hasMixedAttr || hasRevenue || hasImports) return false;
	if (q.includeImported === false && rollup.hasNonNative) return false;
	if (dimension && !ROLLUP_SESSION_DIMENSIONS.has(dimension)) return false;
	if (q.filters?.some((f) => !ROLLUP_SESSION_DIMENSIONS.has(f.dimension))) return false;
	if (needsBuckets) {
		const interval = q.interval || (q.end - q.start > 366 * 86_400_000 ? "month" : "day");
		if (interval === "minute") return false;
		// Hour splits align on UTC hour boundaries; require whole-hour offsets and whole-hour DST transitions.
		const segments = zoneOffsetSegments(q.start - 86_400_000, q.end + 86_400_000, q.timezone);
		if (!segments.every(([at, offsetMs], i) => offsetMs % 3_600_000 === 0 && (i === 0 || at % 3_600_000 === 0))) {
			return false;
		}
	}
	return true;
}

const nullableMixed = (col: string) =>
	`(min(coalesce(${col}, '')) IS DISTINCT FROM max(coalesce(${col}, '')) OR (bool_or(${col} IS NULL) AND bool_or(${col} IS NOT NULL)))`;

/**
 * Reports read the channel as stored-or-derived, and releases before stored native channels wrote NULL.
 * Only a stored value that differs from another stored value, or from what the empty rows derive, is mixed.
 * Medium and source are compared separately above, so one derivation per session is enough.
 */
const mixedChannel = `(
		min(nullif(acquisition_channel, '')) IS DISTINCT FROM max(nullif(acquisition_channel, ''))
		OR (bool_or(coalesce(acquisition_channel, '') = '') AND coalesce(max(nullif(acquisition_channel, '')) != ${channelFallbackSQL.replaceAll(/\be\.(\w+)/g, "min($1)")}, false))
	)`;

const mixedAttrExpr = `(
	min(source) IS DISTINCT FROM max(source)
	OR min(referrer) IS DISTINCT FROM max(referrer)
	OR min(utm_source) IS DISTINCT FROM max(utm_source)
	OR min(utm_medium) IS DISTINCT FROM max(utm_medium)
	OR min(utm_campaign) IS DISTINCT FROM max(utm_campaign)
	OR min(utm_content) IS DISTINCT FROM max(utm_content)
	OR min(utm_term) IS DISTINCT FROM max(utm_term)
	OR min(browser) IS DISTINCT FROM max(browser)
	OR ${nullableMixed("browser_version")}
	OR min(os) IS DISTINCT FROM max(os)
	OR ${nullableMixed("os_version")}
	OR min(device) IS DISTINCT FROM max(device)
	OR min(country) IS DISTINCT FROM max(country)
	OR ${nullableMixed("region")}
	OR ${nullableMixed("city")}
	OR ${mixedChannel}
)`;

async function queryRows(conn: DuckDBConnection, sql: string, values: DuckDBValue[] = []): Promise<Row[]> {
	return (await conn.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
}

export async function currentRollupWatermark(
	conn: DuckDBConnection,
	db: string,
	coldMeta?: ColdTierMeta,
): Promise<RollupWatermark> {
	const hotSes = (
		await queryRows(
			conn,
			`SELECT count(*)::VARCHAR AS n, coalesce(max(last_at), 0)::VARCHAR AS m FROM ${db}.main.sessions`,
		)
	)[0];
	const hotEv = (
		await queryRows(
			conn,
			`SELECT count(*)::VARCHAR AS n, coalesce(max(received_at), 0)::VARCHAR AS m FROM ${db}.main.events`,
		)
	)[0];
	let sessionCount = Number(hotSes?.n ?? 0);
	let maxLastAt = Number(hotSes?.m ?? 0);
	let eventCount = Number(hotEv?.n ?? 0);
	let maxReceivedAt = Number(hotEv?.m ?? 0);
	if (coldMeta?.hasColdSessions || coldMeta?.hasColdEvents) {
		const cold = (
			await queryRows(
				conn,
				`SELECT
					coalesce(sum(row_count) FILTER(WHERE table_name='sessions'), 0)::VARCHAR AS sn,
					coalesce(max(max_ts) FILTER(WHERE table_name='sessions'), 0)::VARCHAR AS sm,
					coalesce(sum(row_count) FILTER(WHERE table_name='events'), 0)::VARCHAR AS en,
					coalesce(max(max_ts) FILTER(WHERE table_name='events'), 0)::VARCHAR AS em
				FROM ${db}.main.cold_partitions`,
			)
		)[0];
		sessionCount += Number(cold?.sn ?? 0);
		maxLastAt = Math.max(maxLastAt, Number(cold?.sm ?? 0));
		eventCount += Number(cold?.en ?? 0);
		maxReceivedAt = Math.max(maxReceivedAt, Number(cold?.em ?? 0));
	}
	return { sessionCount, maxLastAt, eventCount, maxReceivedAt };
}

function matchesWatermark(existing: Row | undefined, wm: RollupWatermark): boolean {
	return Boolean(
		existing &&
			Number(existing.version) === ROLLUP_VERSION &&
			Number(existing.session_count) === wm.sessionCount &&
			Number(existing.max_last_at) === wm.maxLastAt &&
			Number(existing.event_count) === wm.eventCount &&
			Number(existing.max_received_at) === wm.maxReceivedAt,
	);
}

/**
 * Fast O(1) read-only check on catalog ATTACH or before query: if `${db}.rollup.meta` already
 * exists on disk and matches the live `(sessionCount, maxLastAt, eventCount, maxReceivedAt)`
 * watermark, restore `SessionRollupState` without rebuilding.
 */
export async function loadExistingSessionRollup(
	conn: DuckDBConnection,
	db: string,
	coldMeta?: ColdTierMeta,
	precomputedWm?: RollupWatermark,
): Promise<SessionRollupState | undefined> {
	const metaExists =
		(
			await queryRows(
				conn,
				`SELECT 1 FROM duckdb_tables() WHERE database_name=? AND schema_name='rollup' AND table_name='meta'`,
				[db],
			)
		).length > 0;
	if (!metaExists) return undefined;
	const existing = (
		await queryRows(
			conn,
			`SELECT version, session_count, max_last_at, event_count, max_received_at, has_sessionless, has_non_native, has_mixed_attr, has_multi_visitor, has_orphaned_sessions FROM ${db}.rollup.meta WHERE slot=0`,
		).catch(() => [])
	)[0];
	if (!existing || Number(existing.version) !== ROLLUP_VERSION) return undefined;
	const wm = precomputedWm ?? (await currentRollupWatermark(conn, db, coldMeta));
	if (!matchesWatermark(existing, wm)) return undefined;
	return {
		ready: true,
		hasSessionless: Boolean(existing.has_sessionless),
		hasNonNative: Boolean(existing.has_non_native),
		hasMixedAttr: Boolean(existing.has_mixed_attr),
		hasMultiVisitor: Boolean(existing.has_multi_visitor),
		hasOrphanedSessions: Boolean(existing.has_orphaned_sessions),
		...wm,
	};
}

/**
 * Lazily verifies or materializes `${db}.rollup.session_facts` and `${db}.rollup.session_hour_splits`.
 * Lives in the `${db}.rollup` schema (never `${db}.main`), so native online migration and
 * `schema_migrations` remain completely unaffected. Preserved across cold Parquet archiving so
 * historical reports avoid opening cold Parquet files.
 */
export async function ensureSessionRollup(
	conn: DuckDBConnection,
	db: string,
	readDb: string,
	coldMeta?: ColdTierMeta,
	precomputedWm?: RollupWatermark,
): Promise<SessionRollupState> {
	const wm = precomputedWm ?? (await currentRollupWatermark(conn, db, coldMeta));
	if (wm.sessionCount < MIN_SESSIONS_FOR_ROLLUP) {
		return {
			ready: false,
			hasSessionless: false,
			hasNonNative: false,
			hasMixedAttr: false,
			hasMultiVisitor: false,
			hasOrphanedSessions: false,
			...wm,
		};
	}
	const loaded = await loadExistingSessionRollup(conn, db, coldMeta, wm);
	if (loaded) return loaded;

	const pruned = buildPrunedTableSources(db, coldMeta);
	const eventsSource = pruned?.events ?? `${readDb}.events`;
	const sessionsSource = pruned?.sessions ?? `${readDb}.sessions`;
	const flagsRow = (
		await queryRows(
			conn,
			`SELECT
				EXISTS(SELECT 1 FROM ${eventsSource} WHERE session_id='' AND ${excludeNonTrafficSQL()} LIMIT 1) AS sl,
				EXISTS(SELECT 1 FROM ${eventsSource} WHERE source_id!='native' AND ${excludeNonTrafficSQL()} LIMIT 1) AS nn`,
		)
	)[0];
	const hasSessionless = Boolean(flagsRow?.sl);
	const hasNonNative = Boolean(flagsRow?.nn);

	await conn.run(`CREATE SCHEMA IF NOT EXISTS ${db}.rollup`);
	await conn.run("BEGIN TRANSACTION");
	let hasMixedAttr = false;
	let hasMultiVisitor = false;
	let hasOrphanedSessions = false;
	try {
		await conn.run(`
			CREATE OR REPLACE TABLE ${db}.rollup.session_facts AS
			WITH ev_agg AS (
				SELECT
					site_id,
					session_id,
					arg_min(source, received_at) AS ev_source,
					arg_min(referrer, received_at) AS referrer,
					arg_min(utm_source, received_at) AS utm_source,
					arg_min(utm_medium, received_at) AS utm_medium,
					arg_min(utm_campaign, received_at) AS utm_campaign,
					arg_min(utm_content, received_at) AS utm_content,
					arg_min(utm_term, received_at) AS utm_term,
					arg_min(browser, received_at) AS browser,
					arg_min(browser_version, received_at) AS browser_version,
					arg_min(os, received_at) AS os,
					arg_min(os_version, received_at) AS os_version,
					arg_min(device, received_at) AS device,
					arg_min(country, received_at) AS country,
					arg_min(region, received_at) AS region,
					arg_min(city, received_at) AS city,
					arg_min(acquisition_channel, received_at) AS acquisition_channel,
					count(*) FILTER(WHERE name='pageview')::BIGINT AS ev_pageviews,
					count(*)::BIGINT AS ev_events,
					(count(DISTINCT visitor_id) > 1) AS multi_visitor,
					(min(received_at) // 3600000 != max(received_at) // 3600000) AS multi_hour,
					${mixedAttrExpr} AS mixed_attr,
					min(received_at) AS first_ev_at,
					max(received_at) AS last_ev_at
				FROM ${eventsSource}
				WHERE session_id != '' AND ${excludeNonTrafficSQL()}
				GROUP BY site_id, session_id
			)
			SELECT
				s.id,
				s.site_id,
				s.visitor_id,
				s.started_at,
				s.last_at,
				s.last_behavior_at,
				ea.ev_pageviews AS pageviews,
				ea.ev_events AS events,
				s.is_bounce,
				(s.last_behavior_at - s.started_at) / 1000.0 AS duration,
				s.entry_page,
				s.exit_page,
				coalesce(ea.ev_source, s.source) AS source,
				coalesce(ea.referrer, '') AS referrer,
				coalesce(ea.utm_source, '') AS utm_source,
				coalesce(ea.utm_medium, '') AS utm_medium,
				coalesce(ea.utm_campaign, '') AS utm_campaign,
				coalesce(ea.utm_content, '') AS utm_content,
				coalesce(ea.utm_term, '') AS utm_term,
				coalesce(ea.browser, '') AS browser,
				ea.browser_version,
				coalesce(ea.os, '') AS os,
				ea.os_version,
				coalesce(ea.device, '') AS device,
				coalesce(ea.country, '') AS country,
				ea.region,
				ea.city,
				ea.acquisition_channel,
				s.import_id,
				coalesce(ea.multi_visitor, false) AS multi_visitor,
				coalesce(ea.multi_hour, false) AS multi_hour,
				coalesce(ea.mixed_attr, false) AS mixed_attr,
				ea.first_ev_at,
				ea.last_ev_at
			FROM ${sessionsSource} s
			JOIN ev_agg ea ON ea.site_id = s.site_id AND ea.session_id = s.id
			ORDER BY s.site_id, ea.first_ev_at
		`);
		const summary = (
			await queryRows(
				conn,
				`SELECT
					coalesce(bool_or(mixed_attr), false) AS ma,
					coalesce(bool_or(multi_visitor), false) AS mv,
					EXISTS(
						SELECT 1 FROM ${eventsSource} e
						LEFT JOIN ${db}.rollup.session_facts sf ON sf.site_id = e.site_id AND sf.id = e.session_id
						WHERE e.session_id != '' AND ${excludeNonTrafficSQL("e")} AND sf.id IS NULL
						LIMIT 1
					) AS orph
				FROM ${db}.rollup.session_facts`,
			)
		)[0];
		hasMixedAttr = Boolean(summary?.ma);
		hasMultiVisitor = Boolean(summary?.mv);
		hasOrphanedSessions = Boolean(summary?.orph);
		await conn.run(`
			CREATE OR REPLACE TABLE ${db}.rollup.session_hour_splits AS
			SELECT
				e.site_id,
				e.session_id,
				(e.received_at // 3600000) * 3600000 AS hour_ts,
				e.visitor_id,
				count(*) FILTER(WHERE e.name='pageview')::BIGINT AS pageviews,
				count(*)::BIGINT AS events
			FROM ${eventsSource} e
			JOIN ${db}.rollup.session_facts sf ON sf.site_id = e.site_id AND sf.id = e.session_id
			WHERE (sf.multi_hour OR sf.multi_visitor) AND e.session_id != '' AND ${excludeNonTrafficSQL("e")}
			GROUP BY e.site_id, e.session_id, 3, e.visitor_id
			ORDER BY e.site_id, hour_ts
		`);
		await conn.run(`
			CREATE OR REPLACE TABLE ${db}.rollup.meta (
				slot INTEGER PRIMARY KEY,
				version INTEGER NOT NULL,
				session_count BIGINT NOT NULL,
				max_last_at BIGINT NOT NULL,
				event_count BIGINT NOT NULL,
				max_received_at BIGINT NOT NULL,
				has_sessionless BOOLEAN NOT NULL,
				has_non_native BOOLEAN NOT NULL,
				has_mixed_attr BOOLEAN NOT NULL,
				has_multi_visitor BOOLEAN NOT NULL,
				has_orphaned_sessions BOOLEAN NOT NULL
			)
		`);
		await conn.run(
			`INSERT INTO ${db}.rollup.meta VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				ROLLUP_VERSION,
				BigInt(wm.sessionCount),
				BigInt(wm.maxLastAt),
				BigInt(wm.eventCount),
				BigInt(wm.maxReceivedAt),
				hasSessionless,
				hasNonNative,
				hasMixedAttr,
				hasMultiVisitor,
				hasOrphanedSessions,
			],
		);
		await conn.run("COMMIT");
	} catch (error) {
		await conn.run("ROLLBACK").catch(() => {});
		throw error;
	}

	return {
		ready: true,
		hasSessionless,
		hasNonNative,
		hasMixedAttr,
		hasMultiVisitor,
		hasOrphanedSessions,
		...wm,
	};
}

/**
 * Incrementally synchronizes `${db}.rollup` inside an active `ingestMany` transaction for ONLY
 * the touched session IDs (including sessions that received attached payment webhooks).
 */
export async function syncSessionRollupInTx(
	conn: DuckDBConnection,
	db: string,
	state: SessionRollupState,
	delta: RollupIngestDelta,
	eventsSource = `${db}.main.events`,
): Promise<SessionRollupState> {
	if (!state.ready) return state;
	const removeSource = delta.existingDirtyIds ?? delta.dirtyIds;
	const removeIds = [...new Set([...removeSource, ...delta.deletedIds])];
	if (removeIds.length) {
		const inSql =
			removeIds.length <= 64
				? `(${removeIds.map(() => "?").join(",")})`
				: `(SELECT unnest(from_json(?, '["VARCHAR"]')))`;
		const inArgs: DuckDBValue[] = removeIds.length <= 64 ? removeIds : [JSON.stringify(removeIds)];
		const hasLastBounds =
			delta.minRemoveLastAt !== undefined &&
			delta.maxRemoveLastAt !== undefined &&
			Number.isFinite(delta.minRemoveLastAt) &&
			Number.isFinite(delta.maxRemoveLastAt);
		if (hasLastBounds) {
			const minLast = BigInt(delta.minRemoveLastAt! - SESSION_WINDOW_MS);
			const maxLast = BigInt(delta.maxRemoveLastAt! + SESSION_WINDOW_MS);
			await conn.run(
				`DELETE FROM ${db}.rollup.session_facts WHERE last_at >= ? AND last_at <= ? AND id IN ${inSql}`,
				[minLast, maxLast, ...inArgs],
			);
			const minStartMs =
				delta.minRemoveStartedAt !== undefined && Number.isFinite(delta.minRemoveStartedAt)
					? delta.minRemoveStartedAt
					: Math.min(delta.minSessionTs, delta.minRemoveLastAt!);
			const minHour = BigInt(Math.floor((minStartMs - SESSION_WINDOW_MS) / 3_600_000) * 3_600_000);
			const maxHour = BigInt(Math.floor((delta.maxRemoveLastAt! + SESSION_WINDOW_MS) / 3_600_000) * 3_600_000);
			await conn.run(
				`DELETE FROM ${db}.rollup.session_hour_splits WHERE hour_ts >= ? AND hour_ts <= ? AND session_id IN ${inSql}`,
				[minHour, maxHour, ...inArgs],
			);
		} else {
			await conn.run(`DELETE FROM ${db}.rollup.session_facts WHERE id IN ${inSql}`, inArgs);
			await conn.run(`DELETE FROM ${db}.rollup.session_hour_splits WHERE session_id IN ${inSql}`, inArgs);
		}
	}
	let batchMixed = false;
	let batchMultiVisitor = false;
	if (delta.dirtyIds.length) {
		const inSql =
			delta.dirtyIds.length <= 64
				? `(${delta.dirtyIds.map(() => "?").join(",")})`
				: `(SELECT unnest(from_json(?, '["VARCHAR"]')))`;
		const inArgs: DuckDBValue[] =
			delta.dirtyIds.length <= 64 ? [...delta.dirtyIds] : [JSON.stringify(delta.dirtyIds)];
		const minBound = BigInt(delta.minSessionTs - SESSION_WINDOW_MS);
		const maxBound = BigInt(delta.maxSessionTs + SESSION_WINDOW_MS);
		await conn.run(
			`INSERT INTO ${db}.rollup.session_facts
			WITH ev_agg AS (
				SELECT
					site_id,
					session_id,
					arg_min(source, received_at) AS ev_source,
					arg_min(referrer, received_at) AS referrer,
					arg_min(utm_source, received_at) AS utm_source,
					arg_min(utm_medium, received_at) AS utm_medium,
					arg_min(utm_campaign, received_at) AS utm_campaign,
					arg_min(utm_content, received_at) AS utm_content,
					arg_min(utm_term, received_at) AS utm_term,
					arg_min(browser, received_at) AS browser,
					arg_min(browser_version, received_at) AS browser_version,
					arg_min(os, received_at) AS os,
					arg_min(os_version, received_at) AS os_version,
					arg_min(device, received_at) AS device,
					arg_min(country, received_at) AS country,
					arg_min(region, received_at) AS region,
					arg_min(city, received_at) AS city,
					arg_min(acquisition_channel, received_at) AS acquisition_channel,
					count(*) FILTER(WHERE name='pageview')::BIGINT AS ev_pageviews,
					count(*)::BIGINT AS ev_events,
					(count(DISTINCT visitor_id) > 1) AS multi_visitor,
					(min(received_at) // 3600000 != max(received_at) // 3600000) AS multi_hour,
					${mixedAttrExpr} AS mixed_attr,
					min(received_at) AS first_ev_at,
					max(received_at) AS last_ev_at
				FROM ${eventsSource}
				WHERE received_at >= ? AND received_at <= ? AND session_id IN ${inSql} AND ${excludeNonTrafficSQL()}
				GROUP BY site_id, session_id
			)
			SELECT
				s.id, s.site_id, s.visitor_id, s.started_at, s.last_at, s.last_behavior_at,
				ea.ev_pageviews, ea.ev_events, s.is_bounce, (s.last_behavior_at - s.started_at) / 1000.0,
				s.entry_page, s.exit_page, coalesce(ea.ev_source, s.source),
				coalesce(ea.referrer, ''), coalesce(ea.utm_source, ''), coalesce(ea.utm_medium, ''),
				coalesce(ea.utm_campaign, ''), coalesce(ea.utm_content, ''), coalesce(ea.utm_term, ''),
				coalesce(ea.browser, ''), ea.browser_version, coalesce(ea.os, ''),
				ea.os_version, coalesce(ea.device, ''), coalesce(ea.country, ''),
				ea.region, ea.city, ea.acquisition_channel, s.import_id,
				coalesce(ea.multi_visitor, false), coalesce(ea.multi_hour, false), coalesce(ea.mixed_attr, false),
				ea.first_ev_at, ea.last_ev_at
			FROM ${db}.main.sessions s
			JOIN ev_agg ea ON ea.site_id = s.site_id AND ea.session_id = s.id
			WHERE s.last_at >= ? AND s.id IN ${inSql}`,
			[minBound, maxBound, ...inArgs, minBound, ...inArgs],
		);
		const flags = (
			await queryRows(
				conn,
				`SELECT coalesce(bool_or(mixed_attr), false) AS ma, coalesce(bool_or(multi_visitor), false) AS mv, coalesce(bool_or(multi_hour OR multi_visitor), false) AS need_splits
				FROM ${db}.rollup.session_facts WHERE last_at >= ? AND last_at <= ? AND id IN ${inSql}`,
				[minBound, maxBound, ...inArgs],
			)
		)[0];
		batchMixed = Boolean(flags?.ma);
		batchMultiVisitor = Boolean(flags?.mv);
		if (flags?.need_splits) {
			await conn.run(
				`INSERT INTO ${db}.rollup.session_hour_splits
				SELECT
					e.site_id, e.session_id, (e.received_at // 3600000) * 3600000 AS hour_ts,
					e.visitor_id, count(*) FILTER(WHERE e.name='pageview')::BIGINT, count(*)::BIGINT
				FROM ${eventsSource} e
				JOIN ${db}.rollup.session_facts sf ON sf.site_id = e.site_id AND sf.id = e.session_id
				WHERE e.received_at >= ? AND e.received_at <= ? AND e.session_id IN ${inSql}
					AND sf.last_at >= ? AND sf.last_at <= ?
					AND (sf.multi_hour OR sf.multi_visitor) AND ${excludeNonTrafficSQL("e")}
				GROUP BY e.site_id, e.session_id, 3, e.visitor_id`,
				[minBound, maxBound, ...inArgs, minBound, maxBound],
			);
		}
	}
	const nextCount = state.sessionCount + delta.newSessionsDelta;
	const nextMaxLast = Math.max(state.maxLastAt, delta.maxBatchLastAt);
	const nextEventCount = state.eventCount + delta.insertedEventsCount;
	const nextMaxReceivedAt = Math.max(state.maxReceivedAt, delta.maxEventTs);
	const nextHasSessionless = state.hasSessionless || delta.hasSessionlessInBatch;
	const nextHasMixedAttr = state.hasMixedAttr || batchMixed;
	const nextHasMultiVisitor = state.hasMultiVisitor || batchMultiVisitor;
	await conn.run(
		`UPDATE ${db}.rollup.meta SET session_count=?, max_last_at=?, event_count=?, max_received_at=?, has_sessionless=?, has_mixed_attr=?, has_multi_visitor=? WHERE slot=0`,
		[
			BigInt(nextCount),
			BigInt(nextMaxLast),
			BigInt(nextEventCount),
			BigInt(nextMaxReceivedAt),
			nextHasSessionless,
			nextHasMixedAttr,
			nextHasMultiVisitor,
		],
	);
	return {
		ready: true,
		hasSessionless: nextHasSessionless,
		hasNonNative: state.hasNonNative,
		hasMixedAttr: nextHasMixedAttr,
		hasMultiVisitor: nextHasMultiVisitor,
		hasOrphanedSessions: state.hasOrphanedSessions,
		sessionCount: nextCount,
		maxLastAt: nextMaxLast,
		eventCount: nextEventCount,
		maxReceivedAt: nextMaxReceivedAt,
	};
}

/** Drops `${db}.rollup` so destructive mutations (delete/prune/repair/migration) rebuild cleanly on demand. */
export async function dropSessionRollup(conn: DuckDBConnection, db: string): Promise<void> {
	await conn.run(`DROP SCHEMA IF EXISTS ${db}.rollup CASCADE`).catch(() => {});
}
