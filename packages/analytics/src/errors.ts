import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import {
  ERROR_DETAIL_ROWS,
  ERROR_EVENT_NAME,
  ERROR_NOISE_FINGERPRINT,
  ERROR_NOISE_ORIGINS,
  ERROR_RECENT_ROWS,
  ERROR_TREND_BUCKETS,
  errorBreakdownDimensions,
  type ErrorBreakdownDimension,
  type ErrorBreakdownRow,
  type ErrorIssue,
  type ErrorIssueDetail,
  type ErrorOccurrence,
  type ErrorOrigin,
  type ErrorsListOptions,
  type ErrorsReport,
  type ReportRequest,
} from "@evumi/shared";
import { SESSION_WINDOW_MS, field, filterSQL, filtersNeedSessions, type ReportTableSources } from "./report-sql";

type Row = Record<string, unknown>;
type SQL = { sql: string; values: DuckDBValue[] };

/**
 * Both reports read one site's raw "JavaScript Error" events in the selected range: the
 * received_at range prunes row groups, then the event name; imported history holds none, so
 * only native rows are read. Grouping is by the fingerprint property the tracker computed, so
 * no special storage, index or schema is needed, and nothing is read outside the range.
 * Each report is one statement over one scan: the parsed events are materialized once and every
 * part of the answer (issues, totals, trend, noise, releases) aggregates that.
 */
const noiseList = ERROR_NOISE_ORIGINS.map((origin) => `'${origin}'`).join(",");
const lightPropsSchema = `{"fingerprint":"VARCHAR","origin":"VARCHAR","release":"VARCHAR"}`;
const summaryPropsSchema = `{"type":"VARCHAR","message":"VARCHAR","source":"VARCHAR","stack":"VARCHAR"}`;
const detailPropsSchema = `{"type":"VARCHAR","message":"VARCHAR","source":"VARCHAR","stack":"VARCHAR"}`;
const validFingerprint = "regexp_matches(v.fingerprint,'^[0-9a-f]{16}$')";
const bucketSQL = (ts: string, q: ReportRequest) =>
  `least(${ERROR_TREND_BUCKETS - 1},greatest(0,((${ts}-${Math.trunc(q.start)}::BIGINT)*${ERROR_TREND_BUCKETS})//${Math.max(1, Math.trunc(q.end - q.start))}::BIGINT))`;

/** Site, time range, event name and the dashboard's filters. A page filter addresses the event's own page. */
function scope(q: ReportRequest, db: string, tableSources?: ReportTableSources): SQL {
  const filters = filterSQL(q.filters, field, q.goalDefinitions);
  const withSessions = filtersNeedSessions(q.filters);
  const eventsSource = tableSources?.events ?? `${db}.events`;
  const sessionsSource = tableSources?.sessions ?? `${db}.sessions`;
  return {
    sql: `FROM ${eventsSource} e${withSessions ? ` JOIN ${sessionsSource} s ON e.session_id=s.id` : ""} WHERE e.site_id=? AND e.received_at>=? AND e.received_at<?${withSessions ? " AND s.site_id=? AND s.last_at>=? AND s.started_at<?" : ""} AND e.name=? AND e.source_id='native'${filters.sql}`,
    values: [
      q.siteId, BigInt(q.start), BigInt(q.end),
      ...(withSessions ? [q.siteId, BigInt(q.start - SESSION_WINDOW_MS), BigInt(q.end + SESSION_WINDOW_MS)] : []),
      ERROR_EVENT_NAME, ...filters.values,
    ],
  };
}

// One result shape for every part of a report, so the parts can share a statement.
const columns = ["k", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "n1", "n2", "n3", "n4", "n5", "j"] as const;
type Column = (typeof columns)[number];
const part = (kind: string, from: string, select: Partial<Record<Column, string>>) =>
  `SELECT '${kind}' AS kind,${columns.map((c) => `${select[c] ?? (c.startsWith("n") ? "NULL::BIGINT" : "NULL::VARCHAR")} AS ${c}`).join(",")} ${from}`;
const trendJSON = (bucket: string, from: string, key = "") =>
  `(SELECT to_json(list({'b':b,'n':n})) FROM (SELECT ${key}${bucket} AS b,count(*)::BIGINT AS n ${from} GROUP BY ALL))`;

const orderSQL = (options: ErrorsListOptions) => {
  const direction = options.direction === "asc" ? "ASC" : "DESC";
  const key = { occurrences: "occ", visitors: "vis", lastSeen: "last_at", firstSeen: "first_at" }[options.sort];
  return `${key} ${direction},occ DESC,fp`;
};
const trend = (json: unknown): number[] => {
  const counts = new Array<number>(ERROR_TREND_BUCKETS).fill(0);
  // A JSON column arrives as text from some drivers and parsed from others.
  const points = typeof json === "string" ? (JSON.parse(json) as unknown) : json;
  if (Array.isArray(points)) for (const point of points as { b: number; n: number }[]) counts[Math.min(ERROR_TREND_BUCKETS - 1, Math.max(0, Number(point.b)))] = Number(point.n);
  return counts;
};
const num = (value: unknown) => Number(value ?? 0);
const str = (value: unknown) => (value == null ? "" : String(value));
const firstFrame = (stack: unknown): string => {
  const text = str(stack);
  if (!text) return "";
  const idx = text.indexOf("\n");
  return (idx < 0 ? text : text.slice(0, idx)).trim();
};
const issueOf = (row: Row, trendJson: unknown): ErrorIssue => {
  const source = str(row.s6);
  const pathname = str(row.s7);
  const culprit = firstFrame(row.s5);
  return {
    fingerprint: str(row.k), type: str(row.s1), message: str(row.s2), origin: (str(row.s3) || "unknown") as ErrorOrigin, release: str(row.s4),
    ...(source ? { source } : {}),
    ...(pathname ? { pathname } : {}),
    ...(culprit ? { culprit } : {}),
    occurrences: num(row.n1), visitors: num(row.n2), firstSeen: num(row.n3), lastSeen: num(row.n4), trend: trend(trendJson),
  };
};

/** Exported for tests of the SQL invariants. */
export function buildErrorsSQL(db: string, q: ReportRequest, options: ErrorsListOptions, tableSources?: ReportTableSources): SQL {
  const s = scope(q, db, tableSources);
  const eventsSource = tableSources?.events ?? `${db}.events`;
  const issueFilters = `${options.origin ? " AND origin=?" : ""}${options.release ? " AND release=?" : ""}`;
  const issueValues: DuckDBValue[] = [...(options.origin ? [options.origin] : []), ...(options.release ? [options.release] : [])];
  // When search is empty, rank and paginate issues_base FIRST so latest_props only scans and parses JSON for the displayed page.
  const pagingCtes = options.search
    ? `latest_props AS (SELECT id,coalesce(v.type,'Error') AS type,coalesce(v.message,'') AS message,coalesce(v.source,'') AS source,split_part(coalesce(v.stack,''),chr(10),1) AS culprit,coalesce(pathname,'') AS pathname FROM (SELECT e.id,e.pathname,json_transform(e.props,'${summaryPropsSchema}') AS v,row_number() OVER (PARTITION BY e.id ORDER BY e.received_at DESC,e.sequence DESC) AS rn FROM ${eventsSource} e WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND e.name=? AND e.source_id='native' AND e.received_at>=(SELECT min(last_at) FROM issues_base) AND e.received_at<=(SELECT max(last_at) FROM issues_base) AND e.id IN (SELECT latest_id FROM issues_base)) t WHERE rn=1),
issues AS (SELECT b.fp,b.occ,b.vis,b.first_at,b.last_at,coalesce(p.type,'Error') AS type,coalesce(p.message,'') AS message,b.origin,b.release,coalesce(p.culprit,'') AS culprit,coalesce(p.source,'') AS source,coalesce(p.pathname,'') AS pathname FROM issues_base b LEFT JOIN latest_props p ON p.id=b.latest_id),
ranked AS (SELECT *,row_number() OVER (ORDER BY ${orderSQL(options)}) AS rk,count(*) OVER () AS total FROM issues WHERE contains(lower(message||' '||type),lower(?))),
paged AS (SELECT * FROM ranked WHERE rk>? AND rk<=?)`
    : `ranked_base AS (SELECT *,row_number() OVER (ORDER BY ${orderSQL(options)}) AS rk,count(*) OVER () AS total FROM issues_base),
paged_base AS MATERIALIZED (SELECT * FROM ranked_base WHERE rk>? AND rk<=?),
latest_props AS (SELECT id,coalesce(v.type,'Error') AS type,coalesce(v.message,'') AS message,coalesce(v.source,'') AS source,split_part(coalesce(v.stack,''),chr(10),1) AS culprit,coalesce(pathname,'') AS pathname FROM (SELECT e.id,e.pathname,json_transform(e.props,'${summaryPropsSchema}') AS v,row_number() OVER (PARTITION BY e.id ORDER BY e.received_at DESC,e.sequence DESC) AS rn FROM ${eventsSource} e WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND e.name=? AND e.source_id='native' AND e.received_at>=(SELECT min(last_at) FROM paged_base) AND e.received_at<=(SELECT max(last_at) FROM paged_base) AND e.id IN (SELECT latest_id FROM paged_base)) t WHERE rn=1),
paged AS (SELECT b.fp,b.occ,b.vis,b.first_at,b.last_at,coalesce(p.type,'Error') AS type,coalesce(p.message,'') AS message,b.origin,b.release,coalesce(p.culprit,'') AS culprit,coalesce(p.source,'') AS source,coalesce(p.pathname,'') AS pathname,b.rk,b.total FROM paged_base b LEFT JOIN latest_props p ON p.id=b.latest_id)`;
  const sql = `WITH parsed AS (SELECT e.id AS id,e.sequence AS seq,json_transform(e.props,'${lightPropsSchema}') AS v,e.visitor_id AS vid,e.received_at AS ts ${s.sql}),
ev AS MATERIALIZED (SELECT id,seq,v.fingerprint AS fp,coalesce(nullif(v.origin,''),'unknown') AS origin,coalesce(v.release,'') AS release,vid,ts,${bucketSQL("ts", q)} AS b FROM parsed WHERE ${validFingerprint}),
fev AS (SELECT * FROM ev WHERE origin NOT IN (${noiseList}) AND fp<>'${ERROR_NOISE_FINGERPRINT}'${issueFilters}),
issues_base AS (SELECT fp,count(*)::BIGINT AS occ,count(DISTINCT vid)::BIGINT AS vis,min(ts) AS first_at,max(ts) AS last_at,arg_max(origin,row(ts,seq,id)) AS origin,arg_max(release,row(ts,seq,id)) AS release,arg_max(id,row(ts,seq,id)) AS latest_id FROM fev GROUP BY fp),
${pagingCtes},
trends AS (SELECT fp,to_json(list({'b':b,'n':n})) AS t FROM (SELECT fp,b,count(*)::BIGINT AS n FROM fev WHERE fp IN (SELECT fp FROM paged) GROUP BY ALL) GROUP BY fp)
${part("issue", "FROM paged p LEFT JOIN trends t ON t.fp=p.fp", { k: "p.fp", s1: "p.type", s2: "p.message", s3: "p.origin", s4: "p.release", s5: "p.culprit", s6: "p.source", s7: "p.pathname", n1: "p.occ", n2: "p.vis", n3: "p.first_at", n4: "p.last_at", n5: "p.total", j: "t.t" })}
UNION ALL ${part("summary", "FROM (SELECT count(*)::BIGINT AS occ,count(DISTINCT vid)::BIGINT AS vis,count(DISTINCT fp)::BIGINT AS issues FROM fev)", { n1: "occ", n2: "vis", n3: "issues", j: trendJSON("b", "FROM fev") })}
UNION ALL ${part("noise", "FROM ev WHERE origin IN (" + noiseList + ") GROUP BY origin", { k: "origin", n1: "count(*)::BIGINT" })}
UNION ALL ${part("release", "FROM (SELECT release,count(*)::BIGINT AS n FROM ev WHERE origin NOT IN (" + noiseList + ") AND fp<>'" + ERROR_NOISE_FINGERPRINT + "' AND release<>'' GROUP BY release ORDER BY n DESC,release LIMIT 20)", { k: "release", n1: "n" })}`;
  return {
    sql,
    values: options.search
      ? [...s.values, ...issueValues, q.siteId, BigInt(q.start), BigInt(q.end), ERROR_EVENT_NAME, options.search, options.offset, options.offset + options.limit]
      : [...s.values, ...issueValues, options.offset, options.offset + options.limit, q.siteId, BigInt(q.start), BigInt(q.end), ERROR_EVENT_NAME],
  };
}

/** Issues grouped by fingerprint, totals, a trend, the noise bucket and the releases seen. */
export async function queryErrors(connection: DuckDBConnection, db: string, q: ReportRequest, options: ErrorsListOptions, tableSources?: ReportTableSources): Promise<ErrorsReport> {
  const { sql, values } = buildErrorsSQL(db, q, options, tableSources);
  const rows = (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const issues = rows.filter((row) => row.kind === "issue").map((row) => issueOf(row, row.j));
  const first = rows.find((row) => row.kind === "issue");
  const summary = rows.find((row) => row.kind === "summary");
  const noise = (origin: string) => num(rows.find((row) => row.kind === "noise" && row.k === origin)?.n1);
  const total = num(first?.n5);
  return {
    trendBuckets: ERROR_TREND_BUCKETS,
    summary: { occurrences: num(summary?.n1), visitors: num(summary?.n2), issues: num(summary?.n3), noise: { extension: noise("extension"), opaque: noise("opaque") }, trend: trend(summary?.j) },
    issues: sortIssues(issues, options),
    total,
    hasMore: options.offset + issues.length < total,
    releases: rows.filter((row) => row.kind === "release").sort((a, b) => num(b.n1) - num(a.n1) || str(a.k).localeCompare(str(b.k))).map((row) => str(row.k)),
  };
}
/** UNION ALL does not keep the rank order; this repeats the SQL order for the (at most 100) rows of a page. */
function sortIssues(issues: ErrorIssue[], options: ErrorsListOptions): ErrorIssue[] {
  const key = { occurrences: "occurrences", visitors: "visitors", lastSeen: "lastSeen", firstSeen: "firstSeen" }[options.sort] as "occurrences" | "visitors" | "lastSeen" | "firstSeen";
  const sign = options.direction === "asc" ? 1 : -1;
  return [...issues].sort((a, b) => sign * (a[key] - b[key]) || b.occurrences - a.occurrences || (a.fingerprint < b.fingerprint ? -1 : 1));
}

/** Exported for tests of the SQL invariants. */
export function buildErrorIssueSQL(db: string, q: ReportRequest, fingerprint: string, tableSources?: ReportTableSources): SQL {
  const s = scope(q, db, tableSources);
  const eventsSource = tableSources?.events ?? `${db}.events`;
  const dimensionSQL: Record<ErrorBreakdownDimension, string> = { page: "pathname", browser: "browser", os: "os", release: "release", device: "device" };
  const breakdown = (dimension: ErrorBreakdownDimension) => part(`b:${dimension}`,
    `FROM (SELECT ${dimensionSQL[dimension]} AS name,count(*)::BIGINT AS occ,count(DISTINCT vid)::BIGINT AS vis,row_number() OVER (ORDER BY count(*) DESC,${dimensionSQL[dimension]}) AS rn FROM ev GROUP BY ${dimensionSQL[dimension]}) WHERE rn<=${ERROR_DETAIL_ROWS}`,
    { k: "name", n1: "occ", n2: "vis" });
  const sql = `WITH parsed AS (SELECT e.id AS id,e.sequence AS seq,json_transform(e.props,'${lightPropsSchema}') AS v,e.visitor_id AS vid,e.session_id AS sid,e.received_at AS ts,e.pathname AS pathname,e.browser AS browser,e.os AS os,e.device AS device ${s.sql}),
ev AS MATERIALIZED (SELECT id,seq,coalesce(nullif(v.origin,''),'unknown') AS origin,coalesce(v.release,'') AS release,vid,sid,ts,pathname,coalesce(nullif(browser,''),'') AS browser,coalesce(nullif(os,''),'') AS os,coalesce(nullif(device,''),'') AS device,${bucketSQL("ts", q)} AS b FROM parsed WHERE v.fingerprint=? AND v.fingerprint<>'${ERROR_NOISE_FINGERPRINT}' AND coalesce(nullif(v.origin,''),'unknown') NOT IN (${noiseList})),
recent_ev AS MATERIALIZED (SELECT id,seq,ts,sid,pathname,browser,os,device,release,origin FROM ev ORDER BY ts DESC,seq DESC,id DESC LIMIT ${ERROR_RECENT_ROWS}),
recent_props AS MATERIALIZED (SELECT id,coalesce(v.type,'Error') AS type,coalesce(v.message,'') AS message,coalesce(v.source,'') AS source,coalesce(v.stack,'') AS stack FROM (SELECT e.id,json_transform(e.props,'${detailPropsSchema}') AS v,row_number() OVER (PARTITION BY e.id ORDER BY e.received_at DESC,e.sequence DESC) AS rn FROM ${eventsSource} e WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND e.name=? AND e.source_id='native' AND e.received_at>=(SELECT min(ts) FROM recent_ev) AND e.received_at<=(SELECT max(ts) FROM recent_ev) AND e.id IN (SELECT id FROM recent_ev)) t WHERE rn=1),
latest AS (SELECT r.origin,r.release,r.pathname,p.type,p.message,p.source,p.stack FROM recent_ev r LEFT JOIN recent_props p ON p.id=r.id ORDER BY r.ts DESC,r.seq DESC,r.id DESC LIMIT 1)
${part("issue", "FROM (SELECT count(*)::BIGINT AS occ,count(DISTINCT vid)::BIGINT AS vis,min(ts) AS first_at,max(ts) AS last_at FROM ev) a LEFT JOIN latest l ON true", { s1: "l.type", s2: "l.message", s3: "l.origin", s4: "l.release", s5: "l.stack", s6: "l.source", s7: "l.pathname", n1: "a.occ", n2: "a.vis", n3: "a.first_at", n4: "a.last_at", j: trendJSON("b", "FROM ev") })}
${errorBreakdownDimensions.map((dimension) => `UNION ALL ${breakdown(dimension)}`).join("\n")}
UNION ALL ${part("recent", "FROM recent_ev r LEFT JOIN recent_props p ON p.id=r.id", { k: "r.sid", s1: "r.pathname", s2: "r.browser", s3: "r.os", s4: "r.device", s5: "r.release", s6: "p.source", s7: "p.message", s8: "p.stack", n1: "r.ts" })}`;
  return { sql, values: [...s.values, fingerprint, q.siteId, BigInt(q.start), BigInt(q.end), ERROR_EVENT_NAME] };
}

/** One issue: its frames, breakdowns by page, browser, OS, device and release, and its latest occurrences. */
export async function queryErrorIssue(connection: DuckDBConnection, db: string, q: ReportRequest, fingerprint: string, tableSources?: ReportTableSources): Promise<ErrorIssueDetail> {
  const { sql, values } = buildErrorIssueSQL(db, q, fingerprint, tableSources);
  const rows = (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const head = rows.find((row) => row.kind === "issue");
  const found = num(head?.n1) > 0;
  const issue: ErrorIssue | null = found ? issueOf({ ...head!, k: fingerprint }, head!.j) : null;
  const breakdowns = Object.fromEntries(errorBreakdownDimensions.map((dimension) => [dimension,
    rows.filter((row) => row.kind === `b:${dimension}`).map((row): ErrorBreakdownRow => ({ name: str(row.k), occurrences: num(row.n1), visitors: num(row.n2) }))
      .sort((a, b) => b.occurrences - a.occurrences || a.name.localeCompare(b.name))])) as ErrorIssueDetail["breakdowns"];
  return {
    trendBuckets: ERROR_TREND_BUCKETS,
    issue,
    frames: found && head!.s5 ? str(head!.s5).split("\n").filter(Boolean) : [],
    breakdowns,
    recent: rows.filter((row) => row.kind === "recent").map((row): ErrorOccurrence => {
      const frames = str(row.s8).split("\n").filter(Boolean);
      return {
        at: num(row.n1), sessionId: str(row.k), pathname: str(row.s1), browser: str(row.s2), os: str(row.s3), device: str(row.s4), release: str(row.s5), source: str(row.s6), message: str(row.s7),
        ...(frames.length ? { frames } : {}),
      };
    }).sort((a, b) => b.at - a.at),
  };
}
