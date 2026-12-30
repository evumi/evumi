import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import {
  WEB_VITALS_EVENT_NAME,
  WEB_VITALS_MIN_SAMPLES,
  WEB_VITAL_THRESHOLDS,
  hourBuckets,
  rateWebVital,
  webVitalNames,
  type ReportDimension,
  type ReportRequest,
  type WebVitalName,
  type WebVitalStat,
  type WebVitalsBreakdown,
  type WebVitalsBreakdownOptions,
  type WebVitalsReport,
} from "@evumi/shared";
import { SESSION_WINDOW_MS, field, filterSQL, filtersNeedSessions, localTimestampSQL, type ReportTableSources } from "./report-sql";

type Row = Record<string, unknown>;
type SQL = { sql: string; values: DuckDBValue[] };

/**
 * Percentiles come from a histogram of counts, never from a holistic quantile aggregate:
 * quantile() keeps every value of a group in memory, so its cost grows with the samples.
 * Here each sample is an integer number of units (whole milliseconds; 1/10000 for CLS, the
 * tracker's precision) rounded UP to three significant digits: at most about 4000 bins per
 * metric however many samples there are, counted by an ordinary GROUP BY. Below 1000 units
 * the percentile is exact, above it is at most 1% high, and because every threshold is
 * itself on that grid, comparing a bin with a threshold classifies exactly like the
 * tracker's rateWebVital().
 */
const unitScale = (metric: WebVitalName) => (metric === "CLS" ? 10_000 : 1);
/** One hour, or a layout shift of 100: beyond that a sample is a measurement error, not page experience. */
const highestValue = (metric: WebVitalName) => (metric === "CLS" ? 100 : 3_600_000);
const binSQL = (u: string) =>
  `CASE WHEN ${u}<1000 THEN ${u} WHEN ${u}<10000 THEN ((${u}+9)//10)*10 WHEN ${u}<100000 THEN ((${u}+99)//100)*100 WHEN ${u}<1000000 THEN ((${u}+999)//1000)*1000 ELSE ((${u}+9999)//10000)*10000 END`;
/** Nearest rank: the smallest bin with at least 75% of the samples at or below it. */
const p75SQL = "min(bin) FILTER (WHERE cum >= need)";
const needSQL = (samples: string) => `(3*${samples}+3)//4`;
/** Numeric literals generated from the shared thresholds; never client input. */
const thresholds = (metric: WebVitalName) => {
  const scale = unitScale(metric), [good, poor] = WEB_VITAL_THRESHOLDS[metric];
  return { scale, good: Math.round(good * scale), poor: Math.round(poor * scale), highest: highestValue(metric) };
};
const metricList = webVitalNames.map((metric) => `'${metric}'`).join(",");
const thresholdTable = `(VALUES ${webVitalNames.map((metric) => {
  const t = thresholds(metric);
  return `('${metric}',${t.good},${t.poor})`;
}).join(",")}) th(metric,good,poor)`;
/** A per-metric literal chosen in the scan; cheaper than joining millions of samples to a table of five rows. */
const perMetric = (metric: string, pick: (t: ReturnType<typeof thresholds>) => number) =>
  `CASE ${metric} ${webVitalNames.map((name) => `WHEN '${name}' THEN ${pick(thresholds(name))}`).join(" ")} END`;
const metricSQL = "json_extract_string(e.props,'$.metric')";
const valueSQL = "TRY_CAST(json_extract_string(e.props,'$.value') AS DOUBLE)";
/** Both fields from one parse of the properties; a value that is not a number becomes NULL. */
const sampleSQL = `json_transform(e.props,'{"metric":"VARCHAR","value":"DOUBLE"}')`;
/** All breakdown fields from one JSON parse of the properties. */
const breakdownSampleSQL = `json_transform(e.props,'{"metric":"VARCHAR","value":"DOUBLE","path":"VARCHAR"}')`;
/** The page a sample belongs to: the load or interaction path the tracker recorded, else the event's own page. */
const pageSQL = "coalesce(nullif(json_extract_string(e.props,'$.path'),''),e.pathname)";
const dimensionSQL: Record<WebVitalsBreakdownOptions["dimension"], string> = {
  page: "coalesce(nullif(v.path,''),pathname)",
  device: "device",
  browser: "browser",
  country: "country",
};

/**
 * Site, time range and filters of the samples. Bounded like every raw-event report: the
 * received_at range prunes row groups, then the event name. Imported history holds no
 * Web Vitals, so only native rows are read. A page filter addresses the sample's page.
 */
function sampleScope(q: ReportRequest, db: string, join = "", tableSources?: ReportTableSources): SQL {
  const filters = filterSQL(q.filters, (d: ReportDimension) => (d === "page" ? { sql: pageSQL, values: [] } : field(d)), q.goalDefinitions);
  const withSessions = filtersNeedSessions(q.filters);
  const eventsSource = tableSources?.events ?? `${db}.events`;
  const sessionsSource = tableSources?.sessions ?? `${db}.sessions`;
  return {
    sql: `FROM ${eventsSource} e${withSessions ? ` JOIN ${sessionsSource} s ON e.session_id=s.id` : ""}${join} WHERE e.site_id=? AND e.received_at>=? AND e.received_at<?${withSessions ? " AND s.site_id=? AND s.last_at>=? AND s.started_at<?" : ""} AND e.name=? AND e.source_id='native'${filters.sql}`,
    values: [
      q.siteId, BigInt(q.start), BigInt(q.end),
      ...(withSessions ? [q.siteId, BigInt(q.start - SESSION_WINDOW_MS), BigInt(q.end + SESSION_WINDOW_MS)] : []),
      WEB_VITALS_EVENT_NAME, ...filters.values,
    ],
  };
}

function stat(metric: WebVitalName, row: Row | undefined): WebVitalStat {
  const samples = Number(row?.samples ?? 0), good = Number(row?.good ?? 0), poor = Number(row?.poor ?? 0);
  // The query leaves p75 NULL below the minimum; the check here keeps the rule in one visible place.
  const p75 = row?.p75 == null || samples < WEB_VITALS_MIN_SAMPLES ? null : Number(row.p75) / unitScale(metric);
  return { samples, p75, rating: p75 === null ? null : rateWebVital(metric, p75), good, needsImprovement: samples - good - poor, poor };
}

/** Exported for tests of the SQL invariants. Buckets use the same keys as the overview series. */
export function buildWebVitalsSQL(db: string, q: ReportRequest, tableSources?: ReportTableSources): SQL {
  const interval = q.interval;
  // Hour keys are the shared hourBuckets start instants, so DST changes get their own bucket.
  const scope = sampleScope(q, db, interval === "hour" ? ` ASOF JOIN (SELECT unnest(from_json(?, '["BIGINT"]')) AS at) hb ON e.received_at>=hb.at` : "", tableSources);
  const values = [...(interval === "hour" ? [JSON.stringify(hourBuckets(q.start, q.end, q.timezone))] : []), ...scope.values];
  // Rows carry a number or timestamp; the key text is formatted once per bucket, after aggregation.
  const bucket = !interval ? null
    : interval === "minute" ? "CAST(floor(e.received_at/60000)*60000 AS BIGINT)"
    : interval === "hour" ? "hb.at"
    : `date_trunc('${interval}',${localTimestampSQL("e.received_at", q.start, q.end, q.timezone)})`;
  const label = interval === "day" || interval === "month" ? `strftime(t.bucket,'${interval === "month" ? "%Y-%m-01" : "%Y-%m-%d"}')` : "CAST(t.bucket AS VARCHAR)";
  const key = bucket ? "bucket," : "";
  // Unusable samples and unknown metric names become one NULL group instead of a WHERE clause:
  // DuckDB pushes a filter on a parsed property into the scan and would parse the properties
  // once per condition.
  const sql = `WITH samples AS (SELECT ${bucket ? `${bucket} AS bucket,` : ""}${sampleSQL} AS v ${scope.sql}),
units AS (SELECT ${key}CASE WHEN v.metric IN (${metricList}) THEN v.metric END AS metric,CASE WHEN v.value>=0 AND v.value<=${perMetric("v.metric", (t) => t.highest)} THEN TRY_CAST(round(v.value*${perMetric("v.metric", (t) => t.scale)}) AS BIGINT) END AS u FROM samples),
binned AS MATERIALIZED (SELECT ${key}metric,${binSQL("u")} AS bin,count(*) AS n FROM units GROUP BY ALL),
hist AS (SELECT * FROM binned WHERE bin IS NOT NULL),
merged AS (SELECT metric,bin,sum(n)::BIGINT AS n FROM hist GROUP BY ALL),
totals AS (SELECT m.metric,sum(m.n)::BIGINT AS samples,coalesce(sum(m.n) FILTER (WHERE m.bin<=th.good),0)::BIGINT AS good,coalesce(sum(m.n) FILTER (WHERE m.bin>th.poor),0)::BIGINT AS poor FROM merged m JOIN ${thresholdTable} ON th.metric=m.metric GROUP BY m.metric),
total_p75 AS (SELECT metric,${p75SQL} AS p75 FROM (SELECT m.metric,m.bin,sum(m.n) OVER (PARTITION BY m.metric ORDER BY m.bin) AS cum,${needSQL("t.samples")} AS need FROM merged m JOIN totals t ON t.metric=m.metric WHERE t.samples>=${WEB_VITALS_MIN_SAMPLES}) GROUP BY metric)${bucket ? `,
bucket_totals AS (SELECT bucket,metric,sum(n)::BIGINT AS samples FROM hist GROUP BY ALL),
bucket_p75 AS (SELECT bucket,metric,${p75SQL} AS p75 FROM (SELECT h.bucket,h.metric,h.bin,sum(h.n) OVER (PARTITION BY h.bucket,h.metric ORDER BY h.bin) AS cum,${needSQL("t.samples")} AS need FROM hist h JOIN bucket_totals t ON t.bucket=h.bucket AND t.metric=h.metric WHERE t.samples>=${WEB_VITALS_MIN_SAMPLES}) GROUP BY ALL)` : ""}
SELECT NULL AS bucket,t.metric,t.samples,t.good,t.poor,p.p75 FROM totals t LEFT JOIN total_p75 p ON p.metric=t.metric${bucket ? `
UNION ALL SELECT ${label},t.metric,t.samples,NULL,NULL,p.p75 FROM bucket_totals t LEFT JOIN bucket_p75 p ON p.bucket=t.bucket AND p.metric=t.metric` : ""}`;
  return { sql, values };
}

/** p75, rating distribution and sample counts for all five metrics, plus a p75 trend when an interval is set. */
export async function queryWebVitals(connection: DuckDBConnection, db: string, q: ReportRequest, tableSources?: ReportTableSources): Promise<WebVitalsReport> {
  const { sql, values } = buildWebVitalsSQL(db, q, tableSources);
  const rows = (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const series = new Map<string, WebVitalsReport["series"][number]>();
  for (const row of rows) {
    if (row.bucket === null) continue;
    const date = String(row.bucket), metric = row.metric as WebVitalName, { samples, p75 } = stat(metric, row);
    let point = series.get(date);
    if (!point) series.set(date, (point = { date, metrics: {} }));
    point.metrics[metric] = { p75, samples };
  }
  const instants = q.interval === "hour" || q.interval === "minute";
  return {
    minSamples: WEB_VITALS_MIN_SAMPLES,
    metrics: webVitalNames.map((metric) => ({ metric, ...stat(metric, rows.find((r) => r.bucket === null && r.metric === metric)) })),
    series: [...series.values()].sort((a, b) => (instants ? Number(a.date) - Number(b.date) : a.date < b.date ? -1 : 1)),
  };
}

export function buildWebVitalsBreakdownSQL(db: string, q: ReportRequest, options: WebVitalsBreakdownOptions, tableSources?: ReportTableSources): SQL {
  const scope = sampleScope(q, db, "", tableSources), t = thresholds(options.metric), direction = options.direction === "asc" ? "ASC" : "DESC";
  // Rows without a percentile stay listed after the ranked ones, largest first.
  const order = options.sort === "samples" ? `t.samples ${direction}` : `p.p75 ${direction} NULLS LAST,t.samples DESC`;
  const selectDim = options.dimension === "page" ? "e.pathname AS pathname" : `e.${options.dimension} AS ${options.dimension}`;
  const propsParse = options.dimension === "page" ? breakdownSampleSQL : sampleSQL;
  const sql = `WITH parsed AS (SELECT ${selectDim},${propsParse} AS v ${scope.sql}),
samples AS (SELECT ${dimensionSQL[options.dimension]} AS name,v.value AS value FROM parsed WHERE v.metric=?),
units AS (SELECT name,CASE WHEN value>=0 AND value<=${t.highest} THEN TRY_CAST(round(value*${t.scale}) AS BIGINT) END AS u FROM samples),
binned AS MATERIALIZED (SELECT name,${binSQL("u")} AS bin,count(*) AS n FROM units GROUP BY ALL),
hist AS (SELECT * FROM binned WHERE bin IS NOT NULL),
totals AS (SELECT name,sum(n)::BIGINT AS samples,coalesce(sum(n) FILTER (WHERE bin<=${t.good}),0)::BIGINT AS good,coalesce(sum(n) FILTER (WHERE bin>${t.poor}),0)::BIGINT AS poor FROM hist GROUP BY name),
p AS (SELECT name,${p75SQL} AS p75 FROM (SELECT h.name,h.bin,sum(h.n) OVER (PARTITION BY h.name ORDER BY h.bin) AS cum,${needSQL("t.samples")} AS need FROM hist h JOIN totals t ON t.name=h.name WHERE t.samples>=${WEB_VITALS_MIN_SAMPLES}) GROUP BY name)
SELECT t.name,t.samples,t.good,t.poor,p.p75,count(*) OVER () AS total FROM totals t LEFT JOIN p ON p.name=t.name${options.search ? " WHERE contains(lower(t.name),lower(?))" : ""} ORDER BY ${order},t.name LIMIT ? OFFSET ?`;
  return { sql, values: [...scope.values, options.metric, ...(options.search ? [options.search] : []), options.limit, options.offset] };
}

/** One metric ranked by page, device, browser or country. Rows below the minimum sample keep their counts and get no percentile. */
export async function queryWebVitalsBreakdown(connection: DuckDBConnection, db: string, q: ReportRequest, options: WebVitalsBreakdownOptions, tableSources?: ReportTableSources): Promise<WebVitalsBreakdown> {
  const { sql, values } = buildWebVitalsBreakdownSQL(db, q, options, tableSources);
  const rows = (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const total = Number(rows[0]?.total ?? 0);
  return {
    minSamples: WEB_VITALS_MIN_SAMPLES,
    dimension: options.dimension,
    metric: options.metric,
    rows: rows.map((row) => ({ name: String(row.name), ...stat(options.metric, row) })),
    total,
    hasMore: options.offset + rows.length < total,
  };
}
