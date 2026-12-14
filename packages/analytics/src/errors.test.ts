import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { ERROR_TREND_BUCKETS, validErrorsOptions, type Receipt, type ReportRequest } from "@evumi/shared";
import { buildErrorIssueSQL, buildErrorsSQL, queryErrorIssue, queryErrors } from "./errors";
import { AnalyticsStore } from "./index";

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
    expect(report.issues[0]).toMatchObject({ type: "TypeError", message: "newest wording", origin: "own", release: "1.1.0", source: "window", pathname: "/checkout", culprit: "pay /app.js:3:9", occurrences: 3, visitors: 2, firstSeen: START + HOUR, lastSeen: START + 3 * DAY });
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
      { fp: FP.b, at: START + 3 * HOUR, page: "/other", stack: "" },
    ]);
    const detail = await issue(FP.a);
    expect(detail.issue).toMatchObject({ fingerprint: FP.a, message: "latest", occurrences: 3, visitors: 2, release: "1.1.0", source: "window", pathname: "/cart", culprit: "pay /app.js:3:9" });
    const noStack = await issue(FP.b);
    expect(noStack.issue?.culprit).toBeUndefined();
    expect(detail.issue!.trend).toHaveLength(ERROR_TREND_BUCKETS);
    expect(detail.frames).toEqual(["pay /app.js:3:9", "run /app.js:8:1"]);
    expect(detail.breakdowns.page).toEqual([{ name: "/checkout", occurrences: 2, visitors: 2 }, { name: "/cart", occurrences: 1, visitors: 1 }]);
    expect(detail.breakdowns.browser).toEqual([{ name: "Safari", occurrences: 2, visitors: 1 }, { name: "Chrome", occurrences: 1, visitors: 1 }]);
    expect(detail.breakdowns.os.map((r) => r.name)).toEqual(["iOS", "Mac"]);
    expect(detail.breakdowns.device.map((r) => r.name)).toEqual(["Mobile", "Desktop"]);
    expect(detail.breakdowns.release.map((r) => [r.name, r.occurrences])).toEqual([["1.1.0", 2], ["1.0.0", 1]]);
    expect(detail.recent.map((r) => [r.sessionId, r.pathname, r.at])).toEqual([["s-new", "/cart", START + 3 * HOUR], ["s-mid", "/checkout", START + 2 * HOUR], ["s-old", "/checkout", START + HOUR]]);
    expect(detail.recent[0]).toMatchObject({ browser: "Safari", os: "iOS", device: "Mobile", release: "1.1.0", source: "window", message: "latest", frames: ["pay /app.js:3:9", "run /app.js:8:1"] });
    expect(detail.recent[2]?.frames).toEqual(["old /a.js:1:1"]);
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

  test("noise fingerprint and extension/opaque origins are excluded consistently, and ev AS MATERIALIZED never buffers stack/message", async () => {
    const { insert, list, issue } = await database();
    await insert([
      { fp: FP.a, origin: "own", message: "real bug" },
      // Forged noise fingerprint with non-noise origin must never be listed as an issue.
      { props: { fingerprint: "0000000000000000", origin: "own", type: "Error", message: "forged", release: "9.9.9", source: "window" } },
      // Forged real fingerprint with noise origin must be excluded from both list AND issue detail.
      { props: { fingerprint: FP.a, origin: "extension", type: "Error", message: "ext noise", source: "window", stack: "ext /ext.js:1:1" } },
      { props: { fingerprint: FP.b, origin: "opaque", type: "Error", message: "opaque noise", source: "window" } },
    ]);
    const report = await list();
    expect(report.issues.map((i) => [i.fingerprint, i.occurrences])).toEqual([[FP.a, 1]]);
    expect(report.releases).toEqual([]);
    expect(report.summary.noise).toEqual({ extension: 1, opaque: 1 });
    expect((await issue(FP.a)).issue?.occurrences).toBe(1);
    expect((await issue(FP.b)).issue).toBeNull();

    const listSql = buildErrorsSQL("main", { teamId: "t", siteId: "s", start: START, end: END, timezone: "UTC" }, validErrorsOptions({})).sql;
    const issueSql = buildErrorIssueSQL("main", { teamId: "t", siteId: "s", start: START, end: END, timezone: "UTC" }, FP.a).sql;
    const materializedClause = (sql: string) => sql.match(/ev AS MATERIALIZED \(([^)]+(?:\([^)]*\)[^)]*)*)\)/)?.[1] ?? "";
    expect(materializedClause(listSql)).not.toContain("message");
    expect(materializedClause(listSql)).not.toContain("stack");
    expect(listSql).toContain("split_part(coalesce(v.stack,''),chr(10),1) AS culprit");
    expect(materializedClause(issueSql)).not.toContain("message");
    expect(materializedClause(issueSql)).not.toContain("stack");
  });
});

describe("diagnostic event isolation in AnalyticsStore", () => {
  test("Web Vitals and JavaScript Errors never inflate sessions, traffic metrics, custom events, properties, or timelines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-diag-iso-"));
    const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
    try {
      const at = Date.UTC(2026, 9, 14, 10, 0, 0);
      const receipt = (overrides: Partial<Receipt>): Receipt => ({
        id: crypto.randomUUID(), sequence: "1", receivedAt: at, teamId: "team-1", siteId: "site-1",
        visitorId: "v1", previousVisitorId: "v1", name: "pageview", hostname: "example.com", pathname: "/home",
        referrer: "", source: "Google", props: {}, interactive: true, scrollDepth: null, engagementTime: 0,
        trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
        browser: "Chrome", os: "Mac", device: "Desktop", country: "US", revenue: null, ...overrides,
      } as Receipt);

      await store.ingest({
        id: crypto.randomUUID(),
        teamId: "team-1",
        events: [
          // Pre-pageview JS error (no session exists yet) -> must not open a phantom session.
          receipt({ visitorId: "v-orphan", previousVisitorId: "v-orphan", name: "JavaScript Error", interactive: true, receivedAt: at - 60_000, sequence: "1", props: { fingerprint: FP.a, origin: "own", source: "window", type: "TypeError", message: "secret pre-load crash", stack: "boot /secret.js:1:1" } }),
          // Real single-pageview visit by v1.
          receipt({ visitorId: "v1", previousVisitorId: "v1", name: "pageview", pathname: "/pricing", receivedAt: at, sequence: "2" }),
          // In-session JS error and Web Vitals -> attach to session without altering bounce/duration/events.
          receipt({ visitorId: "v1", previousVisitorId: "v1", name: "JavaScript Error", interactive: true, pathname: "/pricing", receivedAt: at + 10_000, sequence: "3", props: { fingerprint: FP.a, origin: "own", source: "window", type: "TypeError", message: "in-session crash", stack: "pay /checkout.js:10:2" } }),
          receipt({ visitorId: "v1", previousVisitorId: "v1", name: "Web Vitals", interactive: true, pathname: "/pricing", receivedAt: at + 20_000, sequence: "4", props: { metric: "LCP", value: "1200", rating: "good", path: "/pricing" } }),
          // Late Web Vital & JS error > 30 minutes after pageview -> must NOT open new sessions or inflate visits.
          receipt({ visitorId: "v1", previousVisitorId: "v1", name: "Web Vitals", interactive: true, pathname: "/pricing", receivedAt: at + 45 * 60_000, sequence: "5", props: { metric: "CLS", value: "0.05", rating: "good", path: "/pricing" } }),
          receipt({ visitorId: "v1", previousVisitorId: "v1", name: "JavaScript Error", interactive: true, pathname: "/pricing", receivedAt: at + 50 * 60_000, sequence: "6", props: { fingerprint: FP.b, origin: "own", source: "promise", type: "Error", message: "late error", stack: "late /bg.js:2:1" } }),
        ],
      });

      const q: ReportRequest = { teamId: "team-1", siteId: "site-1", start: at - 120_000, end: at + 60 * 60_000, timezone: "UTC" };
      const overview = await store.overviewCard(q);
      // Only v1's single pageview counts: 1 visitor, 1 visit, 1 pageview, 1 event, 100% bounce, 0s duration.
      expect(overview).toMatchObject({ visitors: 1, visits: 1, pageviews: 1, events: 1, bounceRate: 100, visitDuration: 0 });
      // Custom events, properties, property values, realtime, explore, and StatsQueryEngine exclude diagnostic events.
      expect((await store.breakdown(q, "event")).rows).toEqual([]);
      expect(await store.properties(q)).toEqual([]);
      expect((await store.breakdown(q, "prop:stack")).rows.filter((r) => !r.missing)).toEqual([]);
      expect((await store.breakdown(q, "prop:message")).rows.filter((r) => !r.missing)).toEqual([]);
      expect((await store.breakdown(q, "prop:metric")).rows.filter((r) => !r.missing)).toEqual([]);
      expect((await store.details(q, { kind: "events" })).rows).toEqual([]);
      expect((await store.details(q, { kind: "realtime" })).rows.map((r) => r.name)).toEqual(["/pricing"]);
      const sessions = await store.details(q, { kind: "sessions" });
      expect(sessions.rows).toHaveLength(1);
      expect(sessions.rows[0]).toMatchObject({ pageviews: 1, events: 1, bounceRate: 100, duration: 0 });
      const timeline = await store.sessionTimeline(q, sessions.rows[0]!.id);
      expect(timeline.map((e) => e.name)).toEqual(["pageview"]);
      const explore = await store.explore(q, { direction: "forward", path: [] });
      expect(explore.rows).toEqual([{ kind: "page", value: "/pricing", count: 1 }]);
      const stats = await store.statsQuery({ teamId: "team-1", siteId: "site-1", timezone: "UTC" }, { site_id: "example.com", metrics: ["visitors", "visits", "pageviews", "events", "bounce_rate", "visit_duration"], date_range: [new Date(q.start).toISOString(), new Date(q.end - 1).toISOString()] });
      expect(stats.results[0]!.metrics).toEqual([1, 1, 1, 1, 100, 0]);

      // Meanwhile, dedicated Errors and Web Vitals reports STILL count every diagnostic event accurately!
      const errorsReport = await store.errors(q, {});
      expect(errorsReport.summary).toMatchObject({ occurrences: 3, visitors: 2, issues: 2 });
      const issueA = await store.errorIssue(q, FP.a);
      expect(issueA.issue).toMatchObject({ occurrences: 2, visitors: 2 });
      const vitals = await store.webVitals(q);
      expect(vitals.metrics.find((m) => m.metric === "LCP")!.samples).toBe(1);
      expect(vitals.metrics.find((m) => m.metric === "CLS")!.samples).toBe(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sessionTimeline opens a session cleanly across a day boundary when only diagnostic events occurred on Day 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-diag-crossday-"));
    const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
    try {
      const day1 = Date.UTC(2026, 9, 14, 0, 0, 0);
      const day2 = Date.UTC(2026, 9, 15, 0, 0, 0);
      const day3 = Date.UTC(2026, 9, 16, 0, 0, 0);
      const receipt = (overrides: Partial<Receipt>): Receipt => ({
        id: crypto.randomUUID(), sequence: "1", receivedAt: day2 - 5 * 60_000, teamId: "team-1", siteId: "site-1",
        visitorId: "v-cross", previousVisitorId: "v-cross", name: "pageview", hostname: "example.com", pathname: "/pricing",
        referrer: "", source: "Google", props: {}, interactive: true, scrollDepth: null, engagementTime: 0,
        trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
        browser: "Chrome", os: "Mac", device: "Desktop", country: "US", revenue: null, ...overrides,
      } as Receipt);

      await store.ingest({
        id: crypto.randomUUID(),
        teamId: "team-1",
        events: [
          receipt({ name: "pageview", pathname: "/pricing", receivedAt: day2 - 5 * 60_000, sequence: "1" }),
          receipt({ name: "JavaScript Error", interactive: false, pathname: "/pricing", receivedAt: day2 + 5 * 60_000, sequence: "2", props: { fingerprint: FP.a, origin: "own", source: "window", type: "TypeError", message: "after-midnight crash", stack: "fn /app.js:1:1" } }),
        ],
      });

      const day2Query: ReportRequest = { teamId: "team-1", siteId: "site-1", start: day2, end: day3, timezone: "UTC" };
      const issue = await store.errorIssue(day2Query, FP.a);
      expect(issue.recent).toHaveLength(1);
      const sessionId = issue.recent[0]!.sessionId;
      expect(sessionId).not.toBe("");

      // Clicking "View session" from Day 2's error row succeeds even though the only Day 2 event is diagnostic.
      const timeline = await store.sessionTimeline(day2Query, sessionId);
      expect(timeline.map((e) => [e.name, e.pathname])).toEqual([["pageview", "/pricing"]]);
      // Still works with an entry_page filter active across the midnight boundary.
      const filteredTimeline = await store.sessionTimeline(
        { ...day2Query, filters: [{ dimension: "entry_page", operator: "is", values: ["/pricing"] }] },
        sessionId,
      );
      expect(filteredTimeline.map((e) => e.name)).toEqual(["pageview"]);
      // Never leaks diagnostic events into the timeline, and still rejects out-of-range days.
      expect(JSON.stringify(timeline)).not.toContain("after-midnight crash");
      await expect(store.sessionTimeline({ ...day2Query, start: day1 - 86_400_000, end: day1 }, sessionId)).rejects.toThrow("Session not found");
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
