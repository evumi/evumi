import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import {
	HttpError,
	goalPathRegex,
	validTimezone,
	zoneOffset,
	type GoalDefinition,
	type ReportFilter,
} from "@evumi/shared";
// TODO(wire): import from "@evumi/shared" once re-exported in packages/shared/src/index.ts.
import {
	RETENTION_MAX_BUCKETS,
	RETENTION_MAX_COHORTS,
	validRetentionEventSpec,
	validRetentionInterval,
	type RetentionAverageBucket,
	type RetentionBucket,
	type RetentionCohortRow,
	type RetentionEventSpec,
	type RetentionInterval,
	type RetentionReport,
} from "../../shared/src/retention-cohorts";
import { goalSQL } from "./goal-sql";
import { SESSION_WINDOW_MS, excludeDiagnosticSQL, field, filterSQL, filtersNeedSessions, localTimestampSQL, type ReportTableSources } from "./report-sql";

export type RetentionQueryScope = {
	siteId: string;
	start: number;
	end: number;
	timezone: string;
	filters?: ReportFilter[];
	goalDefinitions?: GoalDefinition[];
	identityMode?: "cookieless" | "browser";
	includeImported?: boolean;
	/** Optional clock override (epoch ms) for deterministic tests. Defaults to Date.now(). */
	now?: number;
};

export type RetentionQueryOptions = {
	interval: RetentionInterval;
	maxBuckets: number;
	cohortEvent: RetentionEventSpec;
	returnEvent: RetentionEventSpec;
};

type Row = Record<string, unknown>;

const UNIT_MS: Record<RetentionInterval, number> = {
	day: 86_400_000,
	week: 7 * 86_400_000,
	month: 31 * 86_400_000,
};
const DST_BUFFER_MS = 7_200_000;
const MAX_RETENTION_RANGE_MS = 100 * 366 * 86_400_000;

function roundRate(retained: number, total: number): number {
	if (total <= 0) return 0;
	const clamped = Math.min(total, Math.max(0, retained));
	return Math.round((clamped / total) * 1000) / 10;
}

function eventSpecSQL(
	spec: RetentionEventSpec,
	goals: GoalDefinition[],
	allowEngagementForAny: boolean,
): { sql: string; values: DuckDBValue[] } {
	switch (spec.kind) {
		case "any":
			return {
				sql: allowEngagementForAny ? "e.session_id != ''" : "e.name != 'engagement' AND e.session_id != ''",
				values: [],
			};
		case "pageview":
			if (!spec.pathname) {
				return { sql: "e.name = 'pageview'", values: [] };
			}
			return spec.pathname.includes("*")
				? {
						sql: "e.name = 'pageview' AND regexp_matches(e.pathname, ?)",
						values: [goalPathRegex(spec.pathname)],
					}
				: {
						sql: "e.name = 'pageview' AND e.pathname = ?",
						values: [spec.pathname],
					};
		case "event":
			return { sql: "e.name = ?", values: [spec.name] };
		case "goal": {
			const goal = goals.find((g) => g.id === spec.goalId);
			if (!goal) {
				throw new HttpError(400, "Retention goal is missing its rule");
			}
			return goalSQL(goal);
		}
	}
}

/**
 * Builds the parameterized DuckDB SQL for cohort retention.
 * Exported for unit-test inspection of SQL invariants (no per-row timezone(),
 * no unnecessary sessions joins, bounded return window).
 */
export function buildRetentionSQL(
	db: string,
	scope: RetentionQueryScope,
	req: RetentionQueryOptions,
	now: number,
	tableSources?: ReportTableSources,
): { sql: string; values: DuckDBValue[]; interval: RetentionInterval; maxBuckets: number } {
	const interval = validRetentionInterval(req.interval);
	const maxLimit = RETENTION_MAX_BUCKETS[interval];
	if (!Number.isInteger(req.maxBuckets) || req.maxBuckets < 1 || req.maxBuckets > maxLimit) {
		throw new HttpError(
			400,
			`maxBuckets for ${interval} retention must be an integer between 1 and ${maxLimit}`,
		);
	}
	const timezone = validTimezone(scope.timezone);
	const cohortEvent = validRetentionEventSpec(req.cohortEvent, "cohortEvent");
	const returnEvent = validRetentionEventSpec(req.returnEvent, "returnEvent");
	const goals = scope.goalDefinitions ?? [];
	const reportFilters = scope.filters ?? [];

	const withSessions = filtersNeedSessions(reportFilters);
	const filters = filterSQL(reportFilters, field, goals);
	const hasScrollFilter = reportFilters.some(
		(f) =>
			f.dimension === "goal" &&
			f.values.some((id) => goals.some((g) => g.id === id && g.scrollThreshold !== undefined)),
	);

	const cohortPred = eventSpecSQL(cohortEvent, goals, hasScrollFilter);
	const returnPred = eventSpecSQL(returnEvent, goals, false);

	if (scope.end - scope.start > MAX_RETENTION_RANGE_MS) {
		throw new HttpError(400, "Date range must be at most 100 years");
	}
	const cohortEnd = Math.min(scope.end, now + 1);
	// Add +1 unit + 2h DST fall-back buffer beyond maxBuckets so cohorts near scope.end
	// cover their final bucket completely (including 25-hour DST fall-back days/weeks),
	// while still clamped to now.
	const returnEnd = Math.min(
		now + 1,
		scope.end + (req.maxBuckets + 1) * UNIT_MS[interval] + DST_BUFFER_MS,
	);

	// Share a single [scope.start, returnEnd] offset-segment lookup across both CTEs
	// since cohortEnd <= returnEnd always holds.
	const localTs = localTimestampSQL(
		"e.received_at",
		scope.start,
		Math.max(scope.start, returnEnd),
		timezone,
	);
	const nowOffsetMs = zoneOffset(now, timezone);
	const dateFmt = interval === "month" ? "%Y-%m" : "%Y-%m-%d";
	const nativeOnly = scope.includeImported === false;
	const eventsSource = tableSources?.events ?? `${db}.events`;
	const sessionsSource = tableSources?.sessions ?? `${db}.sessions`;

	const sql = `
WITH
  params AS (
    SELECT date_trunc('${interval}', make_timestamp((CAST(? AS BIGINT) + (${nowOffsetMs})) * 1000))::DATE AS current_bucket
  ),
  cohort_base AS (
    SELECT
      e.visitor_id,
      arg_min(date_trunc('${interval}', ${localTs})::DATE, e.received_at) AS cohort_bucket,
      min(e.received_at) AS first_at
    FROM ${eventsSource} e${withSessions ? ` JOIN ${sessionsSource} s ON e.session_id = s.id` : ""}
    WHERE e.site_id = ?
      AND e.received_at >= ?
      AND e.received_at < ?
      ${withSessions ? "AND s.site_id = ? AND s.last_at >= ? AND s.started_at < ?" : ""}
      ${nativeOnly ? "AND e.source_id = 'native'" : ""}
      AND ${excludeDiagnosticSQL("e")}
      AND (${cohortPred.sql})
      ${filters.sql}
    GROUP BY e.visitor_id
  ),
  cohort_sizes AS (
    SELECT cohort_bucket, count(*) AS cohort_size
    FROM cohort_base
    GROUP BY cohort_bucket
  ),
  ranked_cohorts AS (
    SELECT
      cohort_bucket,
      cohort_size,
      row_number() OVER (ORDER BY cohort_bucket DESC) AS rn,
      count(*) OVER () AS total_cohorts
    FROM cohort_sizes
  ),
  selected_cohorts AS (
    SELECT cohort_bucket, cohort_size, total_cohorts
    FROM ranked_cohorts
    WHERE rn <= ${RETENTION_MAX_COHORTS}
  ),
  selected_visitors AS (
    SELECT cb.visitor_id, cb.cohort_bucket, cb.first_at
    FROM cohort_base cb
    JOIN selected_cohorts sc ON sc.cohort_bucket = cb.cohort_bucket
  ),
  return_activity AS (
    SELECT
      e.visitor_id,
      date_trunc('${interval}', ${localTs})::DATE AS activity_bucket,
      max(e.received_at) AS max_received_at
    FROM ${eventsSource} e
    WHERE e.site_id = ?
      AND e.received_at >= ?
      AND e.received_at < ?
      ${nativeOnly ? "AND e.source_id = 'native'" : ""}
      AND ${excludeDiagnosticSQL("e")}
      AND (${returnPred.sql})
      AND e.visitor_id IN (SELECT visitor_id FROM selected_visitors)
    GROUP BY 1, 2
  ),
  retained AS (
    SELECT
      sv.cohort_bucket,
      datediff('${interval}', sv.cohort_bucket, ra.activity_bucket) AS bucket_offset,
      count(DISTINCT sv.visitor_id) AS retained_visitors
    FROM selected_visitors sv
    JOIN return_activity ra
      ON ra.visitor_id = sv.visitor_id
     AND ra.activity_bucket >= sv.cohort_bucket
     AND ra.max_received_at >= sv.first_at
    CROSS JOIN params p
    WHERE datediff('${interval}', sv.cohort_bucket, ra.activity_bucket)
      BETWEEN 0 AND least(CAST(? AS INTEGER), datediff('${interval}', sv.cohort_bucket, p.current_bucket))
    GROUP BY 1, 2
  )
SELECT
  strftime(sc.cohort_bucket, '${dateFmt}') AS cohort,
  sc.cohort_size,
  sc.total_cohorts,
  datediff('${interval}', sc.cohort_bucket, p.current_bucket) AS elapsed_offset,
  r.bucket_offset,
  r.retained_visitors
FROM selected_cohorts sc
CROSS JOIN params p
LEFT JOIN retained r ON r.cohort_bucket = sc.cohort_bucket
ORDER BY sc.cohort_bucket ASC, r.bucket_offset ASC`;

	const values: DuckDBValue[] = [
		BigInt(now),
		scope.siteId,
		BigInt(scope.start),
		BigInt(cohortEnd),
		...(withSessions ? [scope.siteId, BigInt(scope.start - SESSION_WINDOW_MS), BigInt(cohortEnd + SESSION_WINDOW_MS)] : []),
		...cohortPred.values,
		...filters.values,
		scope.siteId,
		BigInt(scope.start),
		BigInt(returnEnd),
		...returnPred.values,
		req.maxBuckets,
	];

	return { sql, values, interval, maxBuckets: req.maxBuckets };
}

/**
 * Computes cohort retention matrix in DuckDB.
 * Called only while AnalyticsStore holds its serial gate (single connection).
 */
export async function queryRetention(
	connection: DuckDBConnection,
	db: string,
	scope: RetentionQueryScope,
	req: RetentionQueryOptions,
	tableSources?: ReportTableSources,
): Promise<RetentionReport> {
	const now = scope.now ?? Date.now();
	const identityMode = scope.identityMode ?? "cookieless";
	const { sql, values, interval, maxBuckets } = buildRetentionSQL(db, scope, req, now, tableSources);

	if (scope.start >= scope.end || scope.start > now) {
		return {
			interval,
			maxBuckets,
			totalCohorts: 0,
			totalUsers: 0,
			averageRetention: [],
			cohorts: [],
			identityMode,
			multiDayReliable: identityMode === "browser",
		};
	}

	const reader = await connection.runAndReadAll(sql, values);
	const rows = reader.getRowObjectsJson() as Row[];

	const byCohort = new Map<
		string,
		{ cohort: string; size: number; maxElapsed: number; counts: Map<number, number> }
	>();
	let preTruncationCohorts = 0;

	for (const row of rows) {
		const cohort = String(row.cohort);
		const size = Number(row.cohort_size);
		const elapsed = Number(row.elapsed_offset);
		preTruncationCohorts = Math.max(preTruncationCohorts, Number(row.total_cohorts));
		const maxElapsed = Math.min(maxBuckets, elapsed);

		let entry = byCohort.get(cohort);
		if (!entry) {
			entry = { cohort, size, maxElapsed, counts: new Map() };
			byCohort.set(cohort, entry);
		}
		if (row.bucket_offset !== null && row.bucket_offset !== undefined) {
			const offset = Number(row.bucket_offset);
			if (offset >= 0 && offset <= maxElapsed) {
				entry.counts.set(offset, Number(row.retained_visitors));
			}
		}
	}

	const cohorts: RetentionCohortRow[] = [];
	let totalUsers = 0;

	for (const entry of byCohort.values()) {
		const buckets: RetentionBucket[] = [];
		for (let offset = 0; offset <= entry.maxElapsed; offset++) {
			const visitors = entry.counts.get(offset) ?? 0;
			buckets.push({
				offset,
				visitors,
				rate: roundRate(visitors, entry.size),
			});
		}
		cohorts.push({
			cohort: entry.cohort,
			size: entry.size,
			buckets,
		});
		totalUsers += entry.size;
	}

	const averageRetention: RetentionAverageBucket[] = [];
	for (let offset = 0; offset <= maxBuckets; offset++) {
		let visitors = 0;
		let eligibleUsers = 0;
		for (const row of cohorts) {
			const bucket = row.buckets[offset];
			if (bucket !== undefined) {
				visitors += bucket.visitors;
				eligibleUsers += row.size;
			}
		}
		if (eligibleUsers > 0) {
			averageRetention.push({
				offset,
				visitors,
				eligibleUsers,
				rate: roundRate(visitors, eligibleUsers),
			});
		}
	}

	const truncated = preTruncationCohorts > RETENTION_MAX_COHORTS;

	return {
		interval,
		maxBuckets,
		totalCohorts: cohorts.length,
		totalUsers,
		averageRetention,
		cohorts,
		identityMode,
		multiDayReliable: identityMode === "browser",
		...(truncated ? { truncated: true } : {}),
	};
}
