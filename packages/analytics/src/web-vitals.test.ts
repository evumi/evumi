import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { WEB_VITALS_MIN_SAMPLES, hourBuckets, rateWebVital, validWebVitalsBreakdown, type Receipt, type ReportRequest, type WebVitalName } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { buildWebVitalsBreakdownSQL, buildWebVitalsSQL, queryWebVitals, queryWebVitalsBreakdown } from "./web-vitals";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const START = Date.UTC(2026, 2, 1), END = START + 28 * DAY;
const open: Array<{ instance: DuckDBInstance; connection: DuckDBConnection }> = [];
afterEach(() => {
  for (const item of open.splice(0)) { item.connection.closeSync(); item.instance.closeSync(); }
});

type Sample = {
  metric?: string; value?: unknown; path?: string; at?: number; site?: string; name?: string; pathname?: string;
  device?: string; browser?: string; country?: string; session?: string; sourceId?: string; props?: Record<string, unknown>;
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
  async function insert(samples: Sample[]) {
    for (const s of samples) {
      sequence++;
      const props = s.props ?? { metric: s.metric ?? "LCP", value: String(s.value ?? 1000), rating: "good", ...(s.path === undefined ? {} : { path: s.path }) };
      await connection.run(
        `INSERT INTO events (id,site_id,received_at,sequence,visitor_id,session_id,name,hostname,pathname,props,interactive,referrer,source,
          utm_source,utm_medium,utm_campaign,utm_content,utm_term,browser,os,device,country,engagement_time,source_id)
         VALUES (?,?,?,?,?,?,?,'example.com',?,?,false,'','','','','','','',?,'Mac',?,?,0,?)`,
        [`e${sequence}`, s.site ?? "site", BigInt(s.at ?? START + HOUR), BigInt(sequence), `v${sequence}`, s.session ?? `s${sequence}`,
          s.name ?? "Web Vitals", s.pathname ?? "/flushed-here", JSON.stringify(props), s.browser ?? "Chrome", s.device ?? "Desktop",
          s.country ?? "US", s.sourceId ?? "native"],
      );
    }
  }
  const scope = (overrides: Partial<ReportRequest> = {}): ReportRequest =>
    ({ teamId: "team", siteId: "site", start: START, end: END, timezone: "UTC", ...overrides });
  const metric = async (name: WebVitalName, overrides: Partial<ReportRequest> = {}) =>
    (await queryWebVitals(connection, "main", scope(overrides))).metrics.find((m) => m.metric === name)!;
  const breakdown = (input: Record<string, unknown>, overrides: Partial<ReportRequest> = {}) =>
    queryWebVitalsBreakdown(connection, "main", scope(overrides), validWebVitalsBreakdown(input));
  return { connection, insert, scope, metric, breakdown };
}
const repeat = (count: number, sample: (i: number) => Sample) => Array.from({ length: count }, (_, i) => sample(i));

describe("Web Vitals totals", () => {
  test("p75 is the nearest-rank percentile, exact below 1000 units and equal to DuckDB's own quantile there", async () => {
    const { connection, insert, metric } = await database();
    // 40 TTFB samples: 100, 110 ... 490. The 30th smallest (75%) is 390.
    await insert(repeat(40, (i) => ({ metric: "TTFB", value: 100 + i * 10 })));
    const ttfb = await metric("TTFB");
    expect(ttfb).toEqual({ metric: "TTFB", samples: 40, p75: 390, rating: "good", good: 40, needsImprovement: 0, poor: 0 });
    const exact = (await connection.runAndReadAll(
      "SELECT quantile_disc(CAST(json_extract_string(props,'$.value') AS DOUBLE),0.75) AS p FROM events",
    )).getRowObjectsJson() as { p: number }[];
    expect(ttfb.p75).toBe(Number(exact[0]!.p));
    // Metrics without samples are still listed, in report order, with nothing invented.
    const report = await queryWebVitals(connection, "main", { teamId: "team", siteId: "site", start: START, end: END, timezone: "UTC" });
    expect(report.minSamples).toBe(WEB_VITALS_MIN_SAMPLES);
    expect(report.metrics.map((m) => m.metric)).toEqual(["LCP", "INP", "CLS", "FCP", "TTFB"]);
    expect(report.metrics[0]).toEqual({ metric: "LCP", samples: 0, p75: null, rating: null, good: 0, needsImprovement: 0, poor: 0 });
    expect(report.series).toEqual([]);
  });

  test("values of 1000 units or more are rounded up to three significant digits, never down", async () => {
    const { insert, metric } = await database();
    // 30th of 40 is 2504 ms, reported as 2510: never better than measured.
    await insert(repeat(40, (i) => ({ metric: "LCP", value: i < 29 ? 1200 : i === 29 ? 2504 : 9000 })));
    const lcp = await metric("LCP");
    expect(lcp.p75).toBe(2510);
    // 2504 ms is above the 2500 ms threshold, and so is its bin.
    expect(lcp.rating).toBe("needs-improvement");
    expect(lcp.rating).toBe(rateWebVital("LCP", 2504));
    // Slow loads keep three digits too: 12 345 ms becomes 12 400 ms.
    await insert(repeat(200, () => ({ metric: "FCP", value: 12345 })));
    expect((await metric("FCP")).p75).toBe(12400);
  });

  test("the distribution classifies every sample exactly like the tracker, at each threshold", async () => {
    const { insert, metric } = await database();
    await insert([
      ...[2500, 2500.4, 1].map((value) => ({ metric: "LCP", value })),
      ...[2501, 4000].map((value) => ({ metric: "LCP", value })),
      ...[4001, 4000.6, 60000].map((value) => ({ metric: "LCP", value })),
      ...[0, 0.1, 0.09999].map((value) => ({ metric: "CLS", value })),
      ...[0.1001, 0.25].map((value) => ({ metric: "CLS", value })),
      ...[0.2501, 1.7].map((value) => ({ metric: "CLS", value })),
      ...[200, 201, 500, 501].map((value) => ({ metric: "INP", value })),
    ]);
    expect(await metric("LCP")).toMatchObject({ samples: 8, good: 3, needsImprovement: 2, poor: 3 });
    expect(await metric("CLS")).toMatchObject({ samples: 7, good: 3, needsImprovement: 2, poor: 2 });
    expect(await metric("INP")).toMatchObject({ samples: 4, good: 1, needsImprovement: 2, poor: 1 });
    // The stored rating property is never trusted; these samples all claim "good".
  });

  test("CLS keeps the tracker's four decimals and reports a unitless p75", async () => {
    const { insert, metric } = await database();
    await insert(repeat(20, (i) => ({ metric: "CLS", value: i < 14 ? 0.0123 : i === 14 ? 0.0457 : 0.31 })));
    expect(await metric("CLS")).toMatchObject({ samples: 20, p75: 0.0457, rating: "good" });
    await insert(repeat(60, () => ({ metric: "CLS", value: 0.1234 })));
    // 0.1234 is 1234 units: above 1000 units the grid is three digits, rounded up.
    expect(await metric("CLS")).toMatchObject({ samples: 80, p75: 0.124, rating: "needs-improvement" });
  });

  test("only this site's native Web Vitals samples with a usable value count", async () => {
    const { insert, metric, connection, scope } = await database();
    await insert([
      ...repeat(20, () => ({ metric: "LCP", value: 800 })),
      { metric: "LCP", value: 99999, site: "other-site" },
      { metric: "LCP", value: 99999, name: "Signup" },
      { metric: "LCP", value: 99999, sourceId: "import-1" },
      { metric: "LCP", value: 99999, at: START - 1 },
      { metric: "LCP", value: 99999, at: END },
      { metric: "LCP", value: -5 },
      { metric: "LCP", value: "fast" },
      { metric: "LCP", value: "NaN" },
      { metric: "LCP", value: "Infinity" },
      { metric: "LCP", value: 1e300 },
      { metric: "LCP", value: 3_600_001 },
      { metric: "FID", value: 12 },
      { props: {} },
      { props: { metric: "LCP" } },
    ]);
    expect(await metric("LCP")).toEqual({ metric: "LCP", samples: 20, p75: 800, rating: "good", good: 20, needsImprovement: 0, poor: 0 });
    const all = await queryWebVitals(connection, "main", scope());
    expect(all.metrics.reduce((sum, m) => sum + m.samples, 0)).toBe(20);
  });
});

describe("minimum sample rule", () => {
  test("below the minimum there is a sample count and a distribution, never a percentile or a rating", async () => {
    const { insert, metric } = await database();
    await insert(repeat(WEB_VITALS_MIN_SAMPLES - 1, () => ({ metric: "INP", value: 900 })));
    expect(await metric("INP")).toEqual({ metric: "INP", samples: 19, p75: null, rating: null, good: 0, needsImprovement: 0, poor: 19 });
    await insert([{ metric: "INP", value: 900 }]);
    expect(await metric("INP")).toEqual({ metric: "INP", samples: 20, p75: 900, rating: "poor", good: 0, needsImprovement: 0, poor: 20 });
  });

  test("every trend bucket and every ranking row applies the same minimum", async () => {
    const { insert, connection, scope, breakdown } = await database();
    await insert([
      ...repeat(20, () => ({ metric: "LCP", value: 3000, path: "/busy", at: START + HOUR })),
      ...repeat(19, () => ({ metric: "LCP", value: 5000, path: "/quiet", at: START + DAY + HOUR })),
    ]);
    const report = await queryWebVitals(connection, "main", scope({ interval: "day" }));
    expect(report.series).toEqual([
      { date: "2026-03-01", metrics: { LCP: { p75: 3000, samples: 20 } } },
      { date: "2026-03-02", metrics: { LCP: { p75: null, samples: 19 } } },
    ]);
    // 39 samples in total are enough for the range even though one day is not.
    expect(report.metrics[0]).toMatchObject({ samples: 39, p75: 5000 });
    const pages = await breakdown({ dimension: "page", metric: "LCP" });
    expect(pages.rows).toEqual([
      { name: "/busy", samples: 20, p75: 3000, rating: "needs-improvement", good: 0, needsImprovement: 20, poor: 0 },
      { name: "/quiet", samples: 19, p75: null, rating: null, good: 0, needsImprovement: 0, poor: 19 },
    ]);
  });
});

describe("filters", () => {
  test("dashboard filters narrow the samples; a page filter addresses the sample's own page", async () => {
    const { insert, metric } = await database();
    await insert([
      // The tab was hidden on /checkout, but the load being measured was /pricing.
      ...repeat(20, () => ({ metric: "LCP", value: 1000, path: "/pricing", pathname: "/checkout", device: "Mobile", country: "DE" })),
      ...repeat(20, () => ({ metric: "LCP", value: 5000, path: "/checkout", pathname: "/checkout", device: "Desktop", country: "US", browser: "Safari" })),
      // Older trackers without a path property fall back to the event's page.
      ...repeat(20, () => ({ metric: "LCP", value: 7000, pathname: "/legacy" })),
    ]);
    const filter = (dimension: string, values: string[], operator = "is") => ({ filters: [{ dimension, operator, values }] }) as Partial<ReportRequest>;
    expect(await metric("LCP", filter("page", ["/pricing"]))).toMatchObject({ samples: 20, p75: 1000 });
    expect(await metric("LCP", filter("page", ["/checkout"]))).toMatchObject({ samples: 20, p75: 5000 });
    expect(await metric("LCP", filter("page", ["/legacy"]))).toMatchObject({ samples: 20, p75: 7000 });
    expect(await metric("LCP", filter("device", ["Mobile"]))).toMatchObject({ samples: 20, p75: 1000 });
    expect(await metric("LCP", filter("country", ["DE"], "is_not"))).toMatchObject({ samples: 40, p75: 7000 });
    expect(await metric("LCP", filter("browser", ["Saf"], "contains"))).toMatchObject({ samples: 20, p75: 5000 });
    expect(await metric("LCP", { filters: [{ dimension: "device", operator: "is", values: ["Desktop"] }, { dimension: "country", operator: "is", values: ["DE"] }] }))
      .toMatchObject({ samples: 0, p75: null });
    // A goal or another event name selects other events: an honest zero, not an error.
    expect(await metric("LCP", filter("event", ["Signup"]))).toMatchObject({ samples: 0, p75: null });
    expect(await metric("LCP", {
      filters: [{ dimension: "goal", operator: "is", values: ["g1"] }],
      goalDefinitions: [{ id: "g1", name: "Signup", kind: "event", value: "Signup" }],
    })).toMatchObject({ samples: 0 });
  });

  test("entry page filters join the session, bounded by the same range", async () => {
    const { insert, metric, connection } = await database();
    await insert([
      ...repeat(20, (i) => ({ metric: "TTFB", value: 300, session: `landing-${i}` })),
      ...repeat(20, (i) => ({ metric: "TTFB", value: 2500, session: `blog-${i}` })),
    ]);
    await connection.run(`INSERT INTO sessions SELECT DISTINCT session_id,'site',${START},${START + 2 * HOUR},
      CASE WHEN starts_with(session_id,'landing') THEN '/' ELSE '/blog' END,'/' FROM events`);
    expect(await metric("TTFB", { filters: [{ dimension: "entry_page", operator: "is", values: ["/blog"] }] }))
      .toMatchObject({ samples: 20, p75: 2500, rating: "poor" });
    expect(buildWebVitalsSQL("main", { teamId: "team", siteId: "site", start: START, end: END, timezone: "UTC" }).sql).not.toContain("sessions");
  });
});

describe("trend buckets", () => {
  test("days and months follow the site timezone, including a daylight-saving change", async () => {
    const { insert, connection, scope } = await database();
    // New York moves its clocks forward on 2026-03-08 at 07:00 UTC.
    const lateEvening = Date.UTC(2026, 2, 8, 4, 30); // 23:30 on March 7 in New York, already March 8 in UTC
    const afterChange = Date.UTC(2026, 2, 9, 3, 30); // 23:30 on March 8 in New York (UTC-4)
    const lastOfMonth = Date.UTC(2026, 3, 1, 3, 30); // 23:30 on March 31 in New York, April 1 in UTC
    await insert([
      ...repeat(20, () => ({ metric: "LCP", value: 1000, at: lateEvening })),
      ...repeat(20, () => ({ metric: "LCP", value: 2000, at: afterChange })),
      ...repeat(20, () => ({ metric: "LCP", value: 3000, at: lastOfMonth })),
    ]);
    const range = { start: Date.UTC(2026, 2, 1, 5), end: Date.UTC(2026, 3, 1, 4) };
    const days = (timezone: string) => queryWebVitals(connection, "main", scope({ ...range, timezone, interval: "day" }));
    expect((await days("America/New_York")).series.map((p) => [p.date, p.metrics.LCP!.p75])).toEqual([
      ["2026-03-07", 1000], ["2026-03-08", 2000], ["2026-03-31", 3000],
    ]);
    expect((await days("UTC")).series.map((p) => [p.date, p.metrics.LCP!.p75])).toEqual([
      ["2026-03-08", 1000], ["2026-03-09", 2000], ["2026-04-01", 3000],
    ]);
    const months = await queryWebVitals(connection, "main", scope({ ...range, timezone: "America/New_York", interval: "month" }));
    // 60 samples in one local month: the 45th smallest is 3000.
    expect(months.series).toEqual([{ date: "2026-03-01", metrics: { LCP: { p75: 3000, samples: 60 } } }]);
    const sql = buildWebVitalsSQL("main", scope({ ...range, timezone: "America/New_York", interval: "day" })).sql;
    // Offsets are inlined; ICU's per-row timezone() is several times the cost of the scan.
    expect(sql).not.toContain("timezone(");
  });

  test("hours use the dashboard's bucket start instants and minutes use epoch minutes", async () => {
    const { insert, connection, scope } = await database();
    const start = Date.UTC(2026, 2, 8, 5), end = start + 4 * HOUR; // spans the New York clock change
    await insert([
      ...repeat(20, () => ({ metric: "INP", value: 150, at: start + 10 * 60_000 })),
      ...repeat(20, () => ({ metric: "INP", value: 450, at: start + 2 * HOUR + 59 * 60_000 })),
      { metric: "INP", value: 900, at: start + 3 * HOUR + 60_000 },
    ]);
    const buckets = hourBuckets(start, end, "America/New_York");
    const hourly = await queryWebVitals(connection, "main", scope({ start, end, timezone: "America/New_York", interval: "hour" }));
    expect(hourly.series).toEqual([
      { date: String(buckets[0]), metrics: { INP: { p75: 150, samples: 20 } } },
      { date: String(buckets[2]), metrics: { INP: { p75: 450, samples: 20 } } },
      { date: String(buckets[3]), metrics: { INP: { p75: null, samples: 1 } } },
    ]);
    const minutes = await queryWebVitals(connection, "main", scope({ start, end: start + 30 * 60_000, timezone: "UTC", interval: "minute" }));
    expect(minutes.series).toEqual([{ date: String(start + 10 * 60_000), metrics: { INP: { p75: 150, samples: 20 } } }]);
  });

  test("one bucket holds every metric that has samples in it", async () => {
    const { insert, connection, scope } = await database();
    await insert([
      ...repeat(20, () => ({ metric: "LCP", value: 2100 })),
      ...repeat(20, () => ({ metric: "CLS", value: 0.05 })),
      ...repeat(3, () => ({ metric: "TTFB", value: 90 })),
    ]);
    const report = await queryWebVitals(connection, "main", scope({ interval: "day" }));
    expect(report.series).toEqual([{ date: "2026-03-01", metrics: {
      LCP: { p75: 2100, samples: 20 }, CLS: { p75: 0.05, samples: 20 }, TTFB: { p75: null, samples: 3 },
    } }]);
  });
});

describe("rankings", () => {
  async function seeded() {
    const db = await database();
    await db.insert([
      ...repeat(40, (i) => ({ metric: "LCP", value: i < 30 ? 1500 : 6000, path: "/fast", device: "Desktop" })),
      ...repeat(30, () => ({ metric: "LCP", value: 4500, path: "/slow", device: "Mobile" })),
      ...repeat(25, () => ({ metric: "LCP", value: 2600, path: "/middle", device: "Mobile" })),
      ...repeat(5, () => ({ metric: "LCP", value: 9000, path: "/rare", device: "Tablet" })),
      ...repeat(50, () => ({ metric: "INP", value: 700, path: "/fast", device: "Desktop" })),
    ]);
    return db;
  }

  test("the worst p75 comes first by default and rows without a percentile come last in both directions", async () => {
    const { breakdown } = await seeded();
    const worst = await breakdown({ dimension: "page", metric: "LCP" });
    expect(worst).toMatchObject({ minSamples: 20, dimension: "page", metric: "LCP", total: 4, hasMore: false });
    expect(worst.rows.map((r) => [r.name, r.p75, r.samples])).toEqual([
      ["/slow", 4500, 30], ["/middle", 2600, 25], ["/fast", 1500, 40], ["/rare", null, 5],
    ]);
    expect(worst.rows[0]).toEqual({ name: "/slow", samples: 30, p75: 4500, rating: "poor", good: 0, needsImprovement: 0, poor: 30 });
    // 30 of 40 loads are 1500 ms, so the 30th is still 1500: a quarter of slow loads is not yet visible in p75.
    expect(worst.rows[2]).toMatchObject({ good: 30, needsImprovement: 0, poor: 10, rating: "good" });
    const best = await breakdown({ dimension: "page", metric: "LCP", direction: "asc" });
    expect(best.rows.map((r) => r.name)).toEqual(["/fast", "/middle", "/slow", "/rare"]);
  });

  test("sorting by sample count, searching and paging", async () => {
    const { breakdown } = await seeded();
    expect((await breakdown({ dimension: "page", metric: "LCP", sort: "samples" })).rows.map((r) => r.name))
      .toEqual(["/fast", "/slow", "/middle", "/rare"]);
    expect((await breakdown({ dimension: "page", metric: "LCP", sort: "samples", direction: "asc" })).rows.map((r) => r.name))
      .toEqual(["/rare", "/middle", "/slow", "/fast"]);
    const page = await breakdown({ dimension: "page", metric: "LCP", sort: "samples", limit: 2, offset: 1 });
    expect(page).toMatchObject({ total: 4, hasMore: true });
    expect(page.rows.map((r) => r.name)).toEqual(["/slow", "/middle"]);
    const found = await breakdown({ dimension: "page", metric: "LCP", search: "MID" });
    expect(found).toMatchObject({ total: 1, hasMore: false });
    expect(found.rows[0]!.name).toBe("/middle");
  });

  test("devices rank one metric at a time and follow the dashboard filters", async () => {
    const { breakdown } = await seeded();
    const devices = await breakdown({ dimension: "device", metric: "LCP" });
    // Mobile: 30 loads of 4500 and 25 of 2600; the 42nd of 55 is 4500.
    expect(devices.rows.map((r) => [r.name, r.p75, r.samples])).toEqual([["Mobile", 4500, 55], ["Desktop", 1500, 40], ["Tablet", null, 5]]);
    expect((await breakdown({ dimension: "device", metric: "INP" })).rows.map((r) => [r.name, r.p75, r.rating])).toEqual([["Desktop", 700, "poor"]]);
    const filtered = await breakdown({ dimension: "device", metric: "LCP" }, { filters: [{ dimension: "page", operator: "is", values: ["/middle"] }] });
    expect(filtered.rows.map((r) => [r.name, r.p75])).toEqual([["Mobile", 2600]]);
  });

  test("ranking options are validated before any SQL is built", () => {
    const invalid = (input: Record<string, unknown>) => { try { validWebVitalsBreakdown(input); } catch (error) { return (error as { status?: number }).status; } };
    expect(validWebVitalsBreakdown({ dimension: "country" })).toEqual({ dimension: "country", metric: "LCP", sort: "p75", direction: "desc", limit: 25, offset: 0, search: "" });
    for (const input of [
      {}, { dimension: "city" }, { dimension: "prop:plan" }, { dimension: "page", metric: "FID" }, { dimension: "page", sort: "visitors" },
      { dimension: "page", direction: "DESC; DROP TABLE events" }, { dimension: "page", limit: 101 }, { dimension: "page", limit: 0 },
      { dimension: "page", offset: -1 }, { dimension: "page", search: 5 },
    ]) expect(invalid(input)).toBe(400);
  });
});

describe("query discipline", () => {
  test("the SQL is bound by site and time, reads native rows only and never uses a holistic quantile", () => {
    const q: ReportRequest = { teamId: "team", siteId: "site", start: START, end: END, timezone: "Asia/Shanghai", interval: "day",
      filters: [{ dimension: "page", operator: "is", values: ["/a' OR 1=1 --"] }] };
    for (const built of [buildWebVitalsSQL("t_x", q), buildWebVitalsBreakdownSQL("t_x", q, validWebVitalsBreakdown({ dimension: "page", search: "'; DROP" }))]) {
      expect(built.sql).toContain("FROM t_x.events e WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND e.name=? AND e.source_id='native'");
      expect(built.sql).not.toMatch(/quantile|median|percentile|list\(|array_agg/i);
      // Every client value travels as a parameter.
      expect(built.sql).not.toContain("OR 1=1");
      expect(built.sql).not.toContain("DROP");
      expect(built.values.slice(0, 4)).toEqual(["site", BigInt(START), BigInt(END), "Web Vitals"]);
    }
  });
});

describe("through the analytics store", () => {
  test("samples ingested like the collector delivers them are reported from the team database, with session and page filters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-vitals-"));
    const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
    try {
      const at = Date.UTC(2026, 9, 14, 1);
      const receipt = (overrides: Partial<Receipt>): Receipt => ({
        id: crypto.randomUUID(), sequence: "1", receivedAt: at, teamId: "team-a", siteId: "site-a", visitorId: "visitor", previousVisitorId: "prev",
        name: "pageview", hostname: "example.com", pathname: "/", referrer: "", source: "", props: {}, interactive: true, scrollDepth: null,
        engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
        browser: "Chrome", os: "Mac", device: "Desktop", country: "US", revenue: null, ...overrides,
      } as Receipt);
      // 40 visits: a pageview, then the tracker's samples when the page is hidden. Half land on /pricing.
      const events: Receipt[] = [];
      for (let i = 0; i < 40; i++) {
        const visitorId = `v${i}`, page = i < 20 ? "/pricing" : "/blog", device = i % 2 ? "Mobile" : "Desktop";
        events.push(receipt({ visitorId, pathname: page, device, receivedAt: at + i * 1000, sequence: String(i * 10 + 1) }));
        for (const [n, [metric, value]] of ([["LCP", i < 20 ? 1800 : 5200], ["CLS", 0.04], ["TTFB", 300 + i]] as const).entries())
          events.push(receipt({
            visitorId, device, name: "Web Vitals", interactive: false, pathname: page, receivedAt: at + i * 1000 + 500, sequence: String(i * 10 + 2 + n),
            props: { metric, value: String(value), rating: "good", path: page },
          }));
      }
      for (let i = 0; i < events.length; i += 100) await store.ingest({ id: crypto.randomUUID(), teamId: "team-a", events: events.slice(i, i + 100) });
      const q: ReportRequest = { teamId: "team-a", siteId: "site-a", start: at - 1, end: at + 3_600_000, timezone: "Asia/Shanghai" };

      const report = await store.webVitals({ ...q, interval: "hour" });
      expect(report.metrics.map((m) => [m.metric, m.samples, m.p75, m.rating])).toEqual([
        ["LCP", 40, 5200, "poor"], ["INP", 0, null, null], ["CLS", 40, 0.04, "good"], ["FCP", 0, null, null], ["TTFB", 40, 329, "good"],
      ]);
      expect(report.series).toEqual([{ date: String(at), metrics: { LCP: { p75: 5200, samples: 40 }, CLS: { p75: 0.04, samples: 40 }, TTFB: { p75: 329, samples: 40 } } }]);
      // Non-interactive samples leave every visit a bounce, so the session join below sees real sessions.
      const entry = await store.webVitals({ ...q, filters: [{ dimension: "entry_page", operator: "is", values: ["/pricing"] }] });
      expect(entry.metrics[0]).toMatchObject({ metric: "LCP", samples: 20, p75: 1800, rating: "good" });
      const filtered = await store.webVitals({ ...q, filters: [{ dimension: "page", operator: "is", values: ["/blog"] }, { dimension: "device", operator: "is", values: ["Mobile"] }] });
      expect(filtered.metrics[0]).toMatchObject({ samples: 10, p75: null, rating: null, poor: 10 });

      const pages = await store.webVitalsBreakdown(q, { dimension: "page", metric: "LCP" });
      expect(pages.rows.map((r) => [r.name, r.samples, r.p75, r.rating])).toEqual([["/blog", 20, 5200, "poor"], ["/pricing", 20, 1800, "good"]]);
      const devices = await store.webVitalsBreakdown(q, { dimension: "device", metric: "TTFB", sort: "samples", limit: 1 });
      expect(devices).toMatchObject({ total: 2, hasMore: true, dimension: "device", metric: "TTFB" });
      // Options are checked before the query is queued; other tenants and sites see nothing.
      expect(() => store.webVitalsBreakdown(q, { dimension: "pathname; DROP TABLE events" })).toThrow("Invalid Web Vitals dimension");
      expect((await store.webVitals({ ...q, siteId: "site-b" })).metrics.every((m) => m.samples === 0)).toBe(true);
      expect((await store.webVitals({ ...q, teamId: "team-b" })).metrics.every((m) => m.samples === 0)).toBe(true);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

