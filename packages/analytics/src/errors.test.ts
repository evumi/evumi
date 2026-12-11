import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { ERROR_TREND_BUCKETS, validErrorsOptions, type ReportRequest } from "@evumi/shared";
import { buildErrorIssueSQL, buildErrorsSQL, queryErrorIssue, queryErrors } from "./errors";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const START = Date.UTC(2026, 2, 1), END = START + 28 * DAY;
const open: Array<{ instance: DuckDBInstance; connection: DuckDBConnection }> = [];
afterEach(() => { for (const item of open.splice(0)) { item.connection.closeSync(); item.instance.closeSync(); } });

const FP = { a: "aaaaaaaaaaaaaaaa", b: "bbbbbbbbbbbbbbbb", c: "cccccccccccccccc" };
type Occurrence = {
  fp?: string; visitor?: string; at?: number; site?: string; name?: string; page?: string; browser?: string; os?: string; device?: string;
  session?: string; sourceId?: string; props?: Record<string, unknown>;
  type?: string; message?: string; origin?: string; release?: string; source?: string; stack?: string;
};

async function database() {
  const instance = await DuckDBInstance.create(":memory:", { threads: "1" });
  const connection = await instance.connect();
  open.push({ instance, connection });
  await connection.run(`
    CREATE TABLE events (
      id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, received_at BIGINT NOT NULL, sequence BIGINT NOT NULL,
      visitor_id VARCHAR NOT NULL, session_id VARCHAR NOT NULL, name VARCHAR NOT NULL, hostname VARCHAR NOT NULL,
      pathname VARCHAR NOT NULL, props JSON NOT NULL, interactive BOOLEAN NOT NULL, referrer VARCHAR NOT NULL,
      source VARCHAR NOT NULL, utm_source VARCHAR NOT NULL, utm_medium VARCHAR NOT NULL, utm_campaign VARCHAR NOT NULL,
      utm_content VARCHAR NOT NULL, utm_term VARCHAR NOT NULL, browser VARCHAR NOT NULL, os VARCHAR NOT NULL,
      device VARCHAR NOT NULL, country VARCHAR NOT NULL, region VARCHAR DEFAULT '', city VARCHAR DEFAULT '',
      browser_version VARCHAR DEFAULT '', os_version VARCHAR DEFAULT '', acquisition_channel VARCHAR,
      engagement_time BIGINT NOT NULL, source_id VARCHAR NOT NULL DEFAULT 'native'
    );
    CREATE TABLE sessions (
      id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, started_at BIGINT NOT NULL, last_at BIGINT NOT NULL,
      entry_page VARCHAR NOT NULL, exit_page VARCHAR NOT NULL
    );`);
  let sequence = 0;
  /** Stored like the collector stores them: every property value is a string. */
  async function insert(items: Occurrence[]) {
    for (const o of items) {
      sequence++;
      const props = o.props ?? {
        fingerprint: o.fp ?? FP.a, type: o.type ?? "TypeError", message: o.message ?? "x is not a function", origin: o.origin ?? "own",
        source: o.source ?? "window", stack: o.stack ?? "pay /app.js:3:9\nrun /app.js:8:1", ...(o.release === undefined ? {} : { release: o.release }),
      };
      await connection.run(
        `INSERT INTO events (id,site_id,received_at,sequence,visitor_id,session_id,name,hostname,pathname,props,interactive,referrer,source,
          utm_source,utm_medium,utm_campaign,utm_content,utm_term,browser,os,device,country,engagement_time,source_id)
         VALUES (?,?,?,?,?,?,?,'example.com',?,?,false,'','','','','','','',?,?,?,'US',0,?)`,
        [`e${sequence}`, o.site ?? "site", BigInt(o.at ?? START + HOUR), BigInt(sequence), o.visitor ?? `v${sequence}`, o.session ?? `s${sequence}`,
          o.name ?? "JavaScript Error", o.page ?? "/checkout", JSON.stringify(props), o.browser ?? "Chrome", o.os ?? "Mac", o.device ?? "Desktop", o.sourceId ?? "native"],
      );
    }
  }
  const scope = (overrides: Partial<ReportRequest> = {}): ReportRequest => ({ teamId: "team", siteId: "site", start: START, end: END, timezone: "UTC", ...overrides });
  const list = (input: Record<string, unknown> = {}, overrides: Partial<ReportRequest> = {}) => queryErrors(connection, "main", scope(overrides), validErrorsOptions(input));
  const issue = (fingerprint: string, overrides: Partial<ReportRequest> = {}) => queryErrorIssue(connection, "main", scope(overrides), fingerprint);
  return { connection, insert, scope, list, issue };
}
const repeat = (count: number, make: (i: number) => Occurrence) => Array.from({ length: count }, (_, i) => make(i));

describe("error issues", () => {
  test("occurrences group by fingerprint with counts, distinct visitors, first and last seen, and the latest message", async () => {
    const { insert, list } = await database();
    await insert([
      { fp: FP.a, visitor: "v1", at: START + HOUR, message: "old wording", release: "1.0.0" },
      { fp: FP.a, visitor: "v1", at: START + 2 * HOUR, message: "new wording", release: "1.1.0" },
      { fp: FP.a, visitor: "v2", at: START + 3 * DAY, message: "newest wording", release: "1.1.0" },
      { fp: FP.b, visitor: "v3", at: START + 5 * DAY, type: "RangeError", message: "bad range", origin: "third-party" },
    ]);
    const report = await list();
    expect(report.issues.map((i) => i.fingerprint)).toEqual([FP.a, FP.b]);
    expect(report.issues[0]).toMatchObject({ type: "TypeError", message: "newest wording", origin: "own", release: "1.1.0", occurrences: 3, visitors: 2, firstSeen: START + HOUR, lastSeen: START + 3 * DAY });
    expect(report.issues[1]).toMatchObject({ type: "RangeError", origin: "third-party", release: "", occurrences: 1, visitors: 1 });
    expect(report.summary).toMatchObject({ occurrences: 4, visitors: 3, issues: 2, noise: { extension: 0, opaque: 0 } });
    expect(report.total).toBe(2);
    expect(report.hasMore).toBe(false);
    expect(report.releases).toEqual(["1.1.0", "1.0.0"]);
  });

  test("the trend has fixed equal buckets that add up to the occurrences", async () => {
    const { insert, list } = await database();
    await insert([
      { at: START }, { at: START + 1 }, { at: START + 14 * DAY }, { at: END - 1 },
      // On the exclusive end boundary and before the start: outside the range.
      { at: END }, { at: START - 1 },
    ]);
    const report = await list();
    const [only] = report.issues;
    expect(only!.trend).toHaveLength(ERROR_TREND_BUCKETS);
    expect(only!.trend[0]).toBe(2);
    expect(only!.trend[ERROR_TREND_BUCKETS / 2]).toBe(1);
    expect(only!.trend[ERROR_TREND_BUCKETS - 1]).toBe(1);
    expect(only!.trend.reduce((a, b) => a + b, 0)).toBe(4);
    expect(report.summary.trend).toEqual(only!.trend);
  });

  test("sorting, search, paging and totals", async () => {
    const { insert, list } = await database();
    await insert([
      ...repeat(5, (i) => ({ fp: FP.a, visitor: `a${i}`, at: START + DAY + i, message: "alpha failure" })),
      ...repeat(3, (i) => ({ fp: FP.b, visitor: "same", at: START + 9 * DAY + i, message: "beta failure" })),
      ...repeat(1, () => ({ fp: FP.c, at: START + 20 * DAY, message: "gamma crash", type: "ReferenceError" })),
    ]);
    expect((await list()).issues.map((i) => i.fingerprint)).toEqual([FP.a, FP.b, FP.c]);
    expect((await list({ sort: "occurrences", direction: "asc" })).issues.map((i) => i.fingerprint)).toEqual([FP.c, FP.b, FP.a]);
    expect((await list({ sort: "lastSeen" })).issues.map((i) => i.fingerprint)).toEqual([FP.c, FP.b, FP.a]);
    expect((await list({ sort: "firstSeen", direction: "asc" })).issues.map((i) => i.fingerprint)).toEqual([FP.a, FP.b, FP.c]);
    // Three occurrences by one visitor are one affected visitor.
    expect((await list({ sort: "visitors" })).issues.map((i) => [i.fingerprint, i.visitors])).toEqual([[FP.a, 5], [FP.b, 1], [FP.c, 1]]);
    const search = await list({ search: "FAILURE" });
    expect(search.issues.map((i) => i.fingerprint)).toEqual([FP.a, FP.b]);
    expect(search.total).toBe(2);
    expect((await list({ search: "referenceerror" })).issues.map((i) => i.fingerprint)).toEqual([FP.c]);
    const page = await list({ limit: 1, offset: 1 });
    expect(page.issues.map((i) => i.fingerprint)).toEqual([FP.b]);
    expect(page).toMatchObject({ total: 3, hasMore: true });
    expect((await list({ limit: 1, offset: 2 })).hasMore).toBe(false);
    // A search that matches nothing is an empty list, and the totals stay those of the filters.
    const none = await list({ search: "zzz" });
    expect(none).toMatchObject({ issues: [], total: 0, hasMore: false });
    expect(none.summary.occurrences).toBe(9);
  });

  test("release and origin filters narrow issues and totals; the release list keeps every release", async () => {
    const { insert, list } = await database();
    await insert([
      { fp: FP.a, release: "1.0.0", origin: "own" }, { fp: FP.a, release: "1.1.0", origin: "own" },
      { fp: FP.b, release: "1.1.0", origin: "third-party" }, { fp: FP.c, release: "1.1.0", origin: "inline" },
    ]);
    const release = await list({ release: "1.0.0" });
    expect(release.issues.map((i) => [i.fingerprint, i.occurrences])).toEqual([[FP.a, 1]]);
    expect(release.summary).toMatchObject({ occurrences: 1, issues: 1 });
    expect(release.releases).toEqual(["1.1.0", "1.0.0"]);
    expect((await list({ origin: "third-party" })).issues.map((i) => i.fingerprint)).toEqual([FP.b]);
    expect((await list({ origin: "inline", release: "1.1.0" })).issues.map((i) => i.fingerprint)).toEqual([FP.c]);
    expect((await list({ origin: "own", release: "9" })).issues).toEqual([]);
  });

  test("dashboard filters apply: page, browser, os and device", async () => {
    const { insert, list } = await database();
    await insert([
      { fp: FP.a, page: "/checkout", browser: "Chrome", os: "Mac", device: "Desktop" },
      { fp: FP.a, page: "/cart", browser: "Safari", os: "iOS", device: "Mobile" },
      { fp: FP.b, page: "/cart", browser: "Safari", os: "iOS", device: "Mobile" },
    ]);
    const filtered = (dimension: string, value: string) => list({}, { filters: [{ dimension, operator: "is", values: [value] }] } as Partial<ReportRequest>);
    expect((await filtered("page", "/cart")).issues.map((i) => [i.fingerprint, i.occurrences])).toEqual([[FP.a, 1], [FP.b, 1]]);
    expect((await filtered("browser", "Chrome")).issues.map((i) => i.fingerprint)).toEqual([FP.a]);
    expect((await filtered("os", "iOS")).summary.occurrences).toBe(2);
    expect((await filtered("device", "Mobile")).issues).toHaveLength(2);
    expect((await filtered("device", "Tablet")).issues).toEqual([]);
  });

  test("noise is counted in its bucket and never listed or counted as an issue", async () => {
    const { insert, list } = await database();
    await insert([
      { fp: FP.a },
      { props: { fingerprint: "0000000000000000", origin: "opaque", source: "window" } },
      { props: { fingerprint: "0000000000000000", origin: "opaque", source: "window" } },
      { props: { fingerprint: "0000000000000000", origin: "extension", source: "window" } },
    ]);
    const report = await list();
    expect(report.issues.map((i) => i.fingerprint)).toEqual([FP.a]);
    expect(report.summary).toMatchObject({ occurrences: 1, issues: 1, noise: { extension: 1, opaque: 2 } });
  });

  test("only this site's native JavaScript Error events in the range with a valid fingerprint are read", async () => {
    const { insert, list } = await database();
    await insert([
      { fp: FP.a },
      { fp: FP.b, site: "other-site" },
      { fp: FP.b, name: "Signup" },
      { fp: FP.b, sourceId: "ga4" },
      { fp: FP.b, at: START - 1 }, { fp: FP.b, at: END },
      { props: { message: "no fingerprint" } },
      { props: { fingerprint: "not-a-fingerprint; DROP TABLE events" } },
      { props: { fingerprint: "AAAAAAAAAAAAAAAA" } },
    ]);
    const report = await list();
    expect(report.issues.map((i) => i.fingerprint)).toEqual([FP.a]);
    expect(report.summary.occurrences).toBe(1);
  });

  test("an empty range answers an empty report, not an error", async () => {
    const { list } = await database();
    expect(await list()).toMatchObject({ issues: [], total: 0, hasMore: false, releases: [], summary: { occurrences: 0, visitors: 0, issues: 0, noise: { extension: 0, opaque: 0 } } });
  });

  test("client values reach the SQL only as parameters", () => {
    const hostile = "x'; DROP TABLE events; --";
    const { sql, values } = buildErrorsSQL("main", { teamId: "t", siteId: "s", start: START, end: END, timezone: "UTC" }, validErrorsOptions({ search: hostile, release: hostile }));
    expect(sql).not.toContain("DROP TABLE");
    expect(values).toContain(hostile);
    expect(buildErrorIssueSQL("main", { teamId: "t", siteId: "s", start: START, end: END, timezone: "UTC" }, FP.a).sql).not.toContain("DROP");
  });
});

describe("error issue detail", () => {
  test("frames, breakdowns and recent occurrences of one issue", async () => {
    const { insert, issue } = await database();
    await insert([
      { fp: FP.a, at: START + HOUR, visitor: "v1", session: "s-old", page: "/checkout", browser: "Chrome", os: "Mac", device: "Desktop", release: "1.0.0", stack: "old /a.js:1:1" },
      { fp: FP.a, at: START + 2 * HOUR, visitor: "v2", session: "s-mid", page: "/checkout", browser: "Safari", os: "iOS", device: "Mobile", release: "1.1.0" },
      { fp: FP.a, at: START + 3 * HOUR, visitor: "v2", session: "s-new", page: "/cart", browser: "Safari", os: "iOS", device: "Mobile", release: "1.1.0", message: "latest", stack: "pay /app.js:3:9\nrun /app.js:8:1" },
      { fp: FP.b, at: START + 3 * HOUR, page: "/other" },
    ]);
    const detail = await issue(FP.a);
    expect(detail.issue).toMatchObject({ fingerprint: FP.a, message: "latest", occurrences: 3, visitors: 2, release: "1.1.0" });
    expect(detail.issue!.trend).toHaveLength(ERROR_TREND_BUCKETS);
    expect(detail.frames).toEqual(["pay /app.js:3:9", "run /app.js:8:1"]);
    expect(detail.breakdowns.page).toEqual([{ name: "/checkout", occurrences: 2, visitors: 2 }, { name: "/cart", occurrences: 1, visitors: 1 }]);
    expect(detail.breakdowns.browser).toEqual([{ name: "Safari", occurrences: 2, visitors: 1 }, { name: "Chrome", occurrences: 1, visitors: 1 }]);
    expect(detail.breakdowns.os.map((r) => r.name)).toEqual(["iOS", "Mac"]);
    expect(detail.breakdowns.device.map((r) => r.name)).toEqual(["Mobile", "Desktop"]);
    expect(detail.breakdowns.release.map((r) => [r.name, r.occurrences])).toEqual([["1.1.0", 2], ["1.0.0", 1]]);
    expect(detail.recent.map((r) => [r.sessionId, r.pathname, r.at])).toEqual([["s-new", "/cart", START + 3 * HOUR], ["s-mid", "/checkout", START + 2 * HOUR], ["s-old", "/checkout", START + HOUR]]);
    expect(detail.recent[0]).toMatchObject({ browser: "Safari", os: "iOS", device: "Mobile", release: "1.1.0", source: "window", message: "latest" });
  });

  test("an unknown fingerprint, another site's issue and a filtered-out issue are empty, never an error", async () => {
    const { insert, issue } = await database();
    await insert([{ fp: FP.a, site: "other-site" }, { fp: FP.b, page: "/cart" }]);
    for (const detail of [await issue(FP.a), await issue(FP.c), await issue(FP.b, { filters: [{ dimension: "page", operator: "is", values: ["/nope"] }] } as Partial<ReportRequest>)])
      expect(detail).toMatchObject({ issue: null, frames: [], recent: [] });
  });

  test("breakdowns and recent occurrences are bounded", async () => {
    const { insert, issue } = await database();
    await insert(repeat(60, (i) => ({ fp: FP.a, page: `/p/${i}`, at: START + HOUR + i })));
    const detail = await issue(FP.a);
    expect(detail.breakdowns.page).toHaveLength(10);
    expect(detail.recent).toHaveLength(20);
    expect(detail.issue!.occurrences).toBe(60);
  });
});
