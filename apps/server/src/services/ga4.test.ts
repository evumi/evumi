import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { AnalyticsStore } from "@evumi/analytics";
import {
  ga4Reports,
  ga4File,
  ga4Rows,
  mergeGa4Quality,
  emptyGa4Quality,
  loadImportSource,
} from "@evumi/imports";
import type { Ga4Queue, ImportQueue, Ga4Job } from "@evumi/queue";
import { GoogleIntegration } from "./google";
import { Ga4Imports } from "./ga4";
import { ImportService } from "./imports";

const scope = "https://www.googleapis.com/auth/analytics.readonly";
async function fixture() {
  const env = { ...process.env };
  process.env.GOOGLE_CLIENT_ID = "test";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const dir = mkdtempSync(join(tmpdir(), "evumi-ga4-")),
    db = new ControlDatabase(join(dir, "control.sqlite"));
  for (const id of ["owner", "viewer", "other"])
    db.sqlite
      .query(
        "INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(id, id, id + "@example.test", 1, 1);
  const team = db.createTeam("owner", "GA4 test"),
    site = db.createSite("owner", team.id, "example.com", "UTC");
  db.sqlite
    .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
    .run(team.id, "viewer", "viewer");
  const jobs = new Map<string, Ga4Job>(),
    state = {
      available: false,
      failSecondPage: false,
      failedOnce: false,
      deny: false,
      refresh: false,
      requests: [] as { url: string; body: any }[],
    };
  const queue = {
    async add(job: Ga4Job) {
      if (!state.available) throw new Error("Redis down");
      jobs.set(job.id, job);
    },
    async state() {
      return "failed";
    },
    async retry() {},
    async remove(id: string) {
      jobs.delete(id);
    },
    async close() {},
  } as unknown as Ga4Queue;
  const fetcher = async (url: string, init?: RequestInit) => {
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    state.requests.push({ url, body });
    if (url.endsWith("/token"))
      return Response.json({
        access_token: "private-access",
        refresh_token: "private-refresh",
        expires_in: 3600,
        scope: scope + " https://www.googleapis.com/auth/webmasters.readonly",
      });
    if (state.deny)
      return Response.json({ error: "never expose" }, { status: 403 });
    if (state.refresh) {
      state.refresh = false;
      return new Response("", { status: 401 });
    }
    if (url.includes("accountSummaries"))
      return Response.json({
        accountSummaries: [
          {
            displayName: "Example",
            propertySummaries: [
              { property: "properties/123", displayName: "Analytics" },
            ],
          },
        ],
        ...(url.includes("pageToken") ? {} : { nextPageToken: "next" }),
      });
    if (/properties\/123$/.test(url))
      return Response.json({
        name: "properties/123",
        displayName: "Analytics",
        timeZone: "UTC",
      });
    if (url.endsWith("/metadata"))
      return Response.json({
        dimensions: [...new Set(ga4Reports.flatMap((r) => r.dimensions))].map(
          (apiName) => ({ apiName }),
        ),
        metrics: [...new Set(ga4Reports.flatMap((r) => r.metrics))].map(
          (apiName) => ({ apiName }),
        ),
      });
    if (url.endsWith(":checkCompatibility"))
      return Response.json({
        dimensionCompatibilities: body.dimensions.map((d: any) => ({
          dimensionMetadata: { apiName: d.name },
          compatibility: "COMPATIBLE",
        })),
        metricCompatibilities: body.metrics.map((m: any) => ({
          metricMetadata: { apiName: m.name },
          compatibility: "COMPATIBLE",
        })),
      });
    if (url.endsWith(":runReport")) {
      if (
        body.dimensions.length === 1 &&
        body.dimensions[0].name === "hostName"
      )
        return Response.json({
          rows: [{ dimensionValues: [{ value: "example.com" }] }],
          rowCount: 1,
        });
      if (body.limit === "1")
        return Response.json({
          rows: [
            {
              dimensionValues: [
                { value: body.orderBys[0].desc ? "20240102" : "20240101" },
              ],
            },
          ],
        });
      const report = ga4Reports.find(
          (r) =>
            JSON.stringify(r.dimensions) ===
            JSON.stringify(body.dimensions.map((d: any) => d.name)),
        )!,
        date = body.dateRanges[0].startDate,
        index = Number(body.offset);
      if (
        state.failSecondPage &&
        !state.failedOnce &&
        report.dataset === "imported_sources" &&
        index === 1
      ) {
        state.failedOnce = true;
        throw new Error("temporary failure");
      }
      const dimensionValues = report.dimensions.map((k) => ({
        value:
          k === "date"
            ? date.replaceAll("-", "")
            : (
                {
                  sessionSource: index ? "newsletter" : "google",
                  sessionDefaultChannelGroup: index
                    ? "Email"
                    : "Organic Search",
                  sessionMedium: index ? "email" : "organic",
                  hostName: "example.com",
                  pagePath: index ? "/pricing" : "/",
                  landingPage: index ? "/pricing" : "/",
                  eventName: "signup",
                  linkUrl: "(not set)",
                  countryId: "US",
                  region: "California",
                  city: "San Francisco",
                  deviceCategory: index ? "mobile" : "desktop",
                  browser: index ? "Safari" : "Chrome",
                  operatingSystem: index ? "Macintosh" : "Windows",
                  operatingSystemVersion: "1",
                } as Record<string, string>
              )[k] || "(not set)",
      }));
      return Response.json({
        dimensionHeaders: report.dimensions.map((name) => ({ name })),
        metricHeaders: report.metrics.map((name) => ({ name })),
        rows: [
          {
            dimensionValues,
            metricValues: report.metrics.map((k) => ({
              value: (
                {
                  totalUsers: "10",
                  sessions: "12",
                  screenPageViews: "30",
                  engagedSessions: "9",
                  userEngagementDuration: "60.4",
                  eventCount: "11",
                } as Record<string, string>
              )[k],
            })),
          },
        ],
        rowCount:
          report.dataset === "imported_visitors" ||
          report.dataset === "imported_locations" ||
          report.dataset === "imported_custom_events"
            ? 1
            : 2,
        metadata: {
          timeZone: "UTC",
          subjectToThresholding: true,
          samplingMetadatas: [
            { samplesReadCount: "25", samplingSpaceSize: "100" },
          ],
        },
        propertyQuota: { tokensPerDay: { remaining: 1000 } },
      });
    }
    throw Error("Unexpected request");
  };
  const google = new GoogleIntegration(db, "http://localhost:8787", fetcher);
  const url = new URL(google.start("owner", site.id, "ga4").url);
  const redirect = new URL(
    await google.callbackResult("owner", {
      state: url.searchParams.get("state"),
      code: "code",
    }),
  );
  expect(redirect.pathname).toBe(`/${site.domain}/settings/integrations`);
  expect(redirect.search).toBe("");
  const service = new Ga4Imports(db, google, queue, join(dir, "spool"));
  const store = await AnalyticsStore.open(join(dir, "analytics"), {
    memoryLimit: "128MB",
    threads: 1,
  });
  const analytics = async (path: string, p: any) =>
    path === "/imports/check"
      ? store.checkImportCoverage(p.teamId, p.siteId, p)
      : path === "/imports/list"
        ? store.listImports(p.teamId, p.siteId)
        : path === "/imports/revoke"
          ? store.revokeImport(p.teamId, p.siteId, p.id)
          : null;
  const params = {
    property: "properties/123",
    startDate: "2024-01-01",
    endDate: "2024-01-02",
    confirmWholeProperty: true,
  };
  return {
    dir,
    db,
    team,
    site,
    google,
    service,
    store,
    analytics,
    state,
    jobs,
    queue,
    params,
    fetcher,
    close: async () => {
      await service.close();
      await store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      for (const k of [
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "TOKEN_ENCRYPTION_KEY",
      ]) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
    },
  };
}
test("GA4 grant is separate, scope-bound, admin-only; property pagination and 401 refresh preserve Search Console", async () => {
  const s = await fixture();
  try {
    expect(s.google.status("owner", s.site.id).connected).toBe(false);
    expect(s.google.status("owner", s.site.id, "ga4").connected).toBe(true);
    const sc = new URL(s.google.start("owner", s.site.id).url);
    expect(sc.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/webmasters.readonly",
    );
    await s.google.callbackResult("owner", {
      state: sc.searchParams.get("state"),
      code: "sc",
    });
    const first = await s.service.properties("owner", s.site.id);
    expect(first.nextPageToken).toBe("next");
    expect(
      (await s.service.properties("owner", s.site.id, "next")).nextPageToken,
    ).toBe(null);
    s.state.refresh = true;
    expect(
      (await s.service.info("owner", s.site.id, "properties/123")).firstDate,
    ).toBe("2024-01-01");
    expect(
      s.state.requests.filter((r) => r.url.endsWith("/token")).length,
    ).toBe(3);
    await expect(s.service.properties("viewer", s.site.id)).rejects.toThrow(
      "administrator",
    );
    await expect(s.service.properties("other", s.site.id)).rejects.toThrow();
    await expect(
      s.service.info("owner", s.site.id, "properties/123/../../accounts"),
    ).rejects.toThrow("有效");
    s.state.deny = true;
    await expect(s.service.properties("owner", s.site.id)).rejects.toThrow(
      "未允许",
    );
    s.google.disconnect("owner", s.site.id, "ga4");
    expect(s.google.status("owner", s.site.id).connected).toBe(true);
    expect(s.google.status("owner", s.site.id, "ga4").connected).toBe(false);
  } finally {
    await s.close();
  }
});
test("GA4 interrupted day is replaced on retry; outbox carries no tokens; real DuckDB publish and revoke merge exactly once", async () => {
  const s = await fixture();
  try {
    const created = await s.service.create(
      "owner",
      s.site.id,
      s.params,
      s.analytics,
    );
    await s.service.dispatch();
    expect(s.jobs.size).toBe(0);
    expect(s.db.sqlite.query("SELECT dispatched_at FROM outbox").get()).toEqual(
      { dispatched_at: null },
    );
    s.state.available = true;
    await s.service.dispatch();
    const job = s.jobs.get(created.id)!;
    expect(Object.keys(job).sort()).toEqual(["id", "siteId", "teamId"]);
    s.state.failSecondPage = true;
    await expect(s.service.download(job)).rejects.toThrow("暂时无法连接");
    const before = s.db.sqlite
      .query<
        { checkpoint: string },
        []
      >("SELECT checkpoint FROM ga4_import_runs")
      .get()!;
    expect(JSON.parse(before.checkpoint)).toMatchObject({
      reportIndex: 1,
      day: "2024-01-01",
      totalRows: 2,
    });
    const again = new Ga4Imports(
      s.db,
      new GoogleIntegration(s.db, "http://localhost:8787", s.fetcher),
      s.queue,
      join(s.dir, "spool"),
    );
    await again.download(job);
    const outbox = s.db.sqlite
      .query<
        { payload: string; kind: string; dispatched_at: null },
        []
      >("SELECT * FROM outbox")
      .get()!;
    expect(outbox.kind).toBe("import-csv");
    expect(outbox.dispatched_at).toBe(null);
    expect(outbox.payload).not.toContain("private");
    const source = await loadImportSource(
      join(s.dir, "spool"),
      JSON.parse(outbox.payload),
    );
    expect(source.sources).toHaveLength(9);
    expect(
      readFileSync(source.sources[1]!.path, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(5);
    await s.store.stageImport(source.spec, source.sources);
    expect(
      (await s.store.previewImport(s.team.id, s.site.id, job.id)).canPublish,
    ).toBe(true);
    await s.store.publishImport(s.team.id, s.site.id, job.id);
    const q = {
      teamId: s.team.id,
      siteId: s.site.id,
      timezone: "UTC",
      start: Date.parse("2024-01-01"),
      end: Date.parse("2024-01-03"),
    };
    const overview = await s.store.overview(q);
    expect(overview).toMatchObject({
      visitors: 20,
      visits: 24,
      pageviews: 60,
      bounceRate: 25,
      visitDuration: 5,
    });
    const cities = await s.store.breakdown(q, "city");
    expect(cities.rows[0]).toMatchObject({
      name: "San Francisco",
      visitors: 20,
    });
    expect(cities.history?.excluded).toHaveLength(0);
    const channels = await s.store.breakdown(q, "channel");
    expect(channels.rows.map((r) => r.name).sort()).toEqual([
      "Email",
      "Organic Search",
    ]);
    const cp = JSON.parse(
      s.db.sqlite
        .query<
          { checkpoint: string },
          []
        >("SELECT checkpoint FROM ga4_import_runs")
        .get()!.checkpoint,
    );
    expect(cp.quality).toMatchObject({
      thresholded: true,
      sampled: true,
      minimumSamplingRatio: 0.25,
    });
    expect(
      (await s.service.preview("owner", s.site.id, s.params, s.analytics))
        .canImport,
    ).toBe(false);
    await s.store.revokeImport(s.team.id, s.site.id, job.id);
    expect((await s.store.overview(q)).visitors).toBe(0);
  } finally {
    await s.close();
  }
});
test("a GA4 download abandoned by a handoff writes nothing more to the shared spool", async () => {
  const s = await fixture();
  try {
    const created = await s.service.create("owner", s.site.id, s.params, s.analytics);
    await s.service.dispatch(); // create() already started one while the queue was unavailable.
    s.state.available = true;
    await s.service.dispatch();
    const spool = join(s.dir, "spool", created.id);
    const file = () => readdirSync(spool).filter(name => name.endsWith(".csv")).map(name => readFileSync(join(spool, name), "utf8")).join("");
    let atAbort: string | undefined;
    const google = new GoogleIntegration(s.db, "http://localhost:8787", (async (input: any, init: any) => {
      const response = await s.fetcher(input, init);
      // The queues were given up while Google was still answering.
      if (String(input).endsWith(":runReport") && existsSync(spool) && atAbort === undefined) { old.abort(); atAbort = file(); }
      return response;
    }) as typeof fetch);
    const old = new Ga4Imports(s.db, google, { ...s.queue, abort() {} } as never, join(s.dir, "spool"));
    await expect(old.download(s.jobs.get(created.id)!)).rejects.toThrow("重启后继续");
    expect(atAbort).toBeDefined();
    expect(file()).toBe(atAbort!);
  } finally {
    await s.close();
  }
});

test("GA4 preflight refuses unconfirmed/overlapping ranges and changed connections; failed downloads can be removed", async () => {
  const s = await fixture();
  try {
    await expect(
      s.service.create("viewer", s.site.id, s.params, s.analytics),
    ).rejects.toThrow("administrator");
    await expect(
      s.service.create(
        "owner",
        s.site.id,
        { ...s.params, confirmWholeProperty: false },
        s.analytics,
      ),
    ).rejects.toThrow("确认");
    await expect(
      s.service.create(
        "owner",
        s.site.id,
        { ...s.params, endDate: "2999-01-01" },
        s.analytics,
      ),
    ).rejects.toThrow("已结束");
    await expect(
      s.service.create("owner", s.site.id, s.params, async () => ({
        canImport: false,
      })),
    ).rejects.toThrow("重叠");
    const r = await s.service.create("owner", s.site.id, s.params, s.analytics);
    await expect(
      s.service.create("owner", s.site.id, s.params, s.analytics),
    ).rejects.toThrow("重叠导入");
    s.state.available = true;
    await s.service.dispatch();
    const u = new URL(s.google.start("owner", s.site.id, "ga4").url);
    await s.google.callbackResult("owner", {
      state: u.searchParams.get("state"),
      code: "new",
    });
    await expect(s.service.download(s.jobs.get(r.id)!)).rejects.toThrow(
      "连接已更改",
    );
    await s.service.retry("owner", s.site.id, r.id);
    await s.service.download(s.jobs.get(r.id)!);
    const imports = new ImportService(
      s.db,
      {
        async add() {},
        async remove() {},
        async state() {
          return { state: "completed" };
        },
        async close() {},
      } as unknown as ImportQueue,
      join(s.dir, "spool"),
      s.service,
    );
    const list = await imports.list("owner", s.site.id, s.analytics);
    expect(JSON.stringify(list)).not.toContain("private-access");
    expect(list[0]!.ga4).toBeTruthy();
    await imports.action("owner", s.site.id, r.id, "revoke", s.analytics);
    expect(s.db.sqlite.query("SELECT state FROM import_runs").get()).toEqual({
      state: "revoked",
    });
  } finally {
    await s.close();
  }
});
test("GA4 transforms preserve UInt64, compute bounce numerator and retain quality limits without pretending missing fields exist", () => {
  const report = ga4Reports[0]!,
    file = ga4File(report, "2024-01-01", "2024-01-01");
  const response = {
    dimensionHeaders: [{ name: "date" }],
    metricHeaders: report.metrics.map((name) => ({ name })),
    rows: [
      {
        dimensionValues: [{ value: "20240101" }],
        metricValues: ["9007199254740993", "20", "30", "12", "100.5"].map(
          (value) => ({ value }),
        ),
      },
    ],
  };
  expect(ga4Rows(report, file, response, "2024-01-01")[0]).toMatchObject({
    visitors: "9007199254740993",
    visits: "20",
    bounces: "8",
    visit_duration: "101",
  });
  expect(() => ga4Rows(report, file, response, "2024-01-02")).toThrow(
    "日期之外",
  );
  response.rows[0]!.metricValues[3] = { value: "21" };
  expect(() => ga4Rows(report, file, response, "2024-01-01")).toThrow("超过");
  const quality = mergeGa4Quality(
    emptyGa4Quality(),
    {
      dataLossFromOtherRow: true,
      subjectToThresholding: true,
      dataTruncationReasons: [{}],
      schemaRestrictionResponse: { activeMetricRestrictions: [{}] },
      timeZone: "UTC",
    },
    "UTC",
  );
  expect(quality).toMatchObject({
    thresholded: true,
    otherRow: true,
    truncated: true,
    restricted: true,
  });
  expect(() =>
    mergeGa4Quality(quality, { timeZone: "Asia/Shanghai" }, "UTC"),
  ).toThrow("时区");
});
