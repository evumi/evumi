import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase } from "@evumi/db";
import { AnalyticsStore } from "@evumi/analytics";
import type { Receipt } from "@evumi/shared";
import { AnalyticsQueryService } from "./analytics-query";

test("MCP Stats adapter matches native multi-dimensional filters, ordering and pagination", async () => {
  const directory = mkdtempSync(join(tmpdir(), "evumi-mcp-stats-")),
    db = new ControlDatabase(":memory:"),
    store = await AnalyticsStore.open(directory);
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
      .run("owner", "Owner", "owner@test.invalid");
    const team = db.createTeam("owner", "Team"),
      site = db.createSite("owner", team.id, "stats.test", "Asia/Shanghai");
    const scope = { teamId: team.id, siteId: site.id, timezone: site.timezone },
      at = Date.parse("2026-10-01T01:00:00Z");
    const event = (
      id: string,
      t: number,
      extra: Partial<Receipt> = {},
    ): Receipt => ({
      id,
      sequence: String(t + 1),
      receivedAt: at + t * 1000,
      siteId: site.id,
      teamId: team.id,
      visitorId: id,
      previousVisitorId: "previous-" + id,
      name: "pageview",
      hostname: site.domain,
      pathname: "/landing",
      referrer: "",
      source: "",
      props: {},
      interactive: true,
      scrollDepth: null,
      engagementTime: 0,
      trackerVersion: 1,
      utmSource: "",
      utmMedium: "",
      utmCampaign: "",
      utmContent: "",
      utmTerm: "",
      browser: "WeChat",
      os: "Android",
      device: "Mobile",
      country: "CN",
      revenue: null,
      ...extra,
    });
    await store.ingest({
      id: "mcp-stats",
      teamId: team.id,
      events: [
        event("a", 0),
        event("b", 10),
        event("c", 20, { pathname: "/checkout" }),
        event("other", 30, { country: "US" }),
        event("before", 0, {
          receivedAt: at - 86400000,
          pathname: "/previous",
        }),
      ],
    });
    const queries = new AnalyticsQueryService(db, async (_path, raw: any) =>
      store.statsQuery(scope, raw.query, raw.goals),
    );
    const input = {
      metrics: ["visitors", "bounce_rate", "visit_duration"],
      dimensions: ["event:page", "visit:browser"],
      date_range: ["2026-10-01", "2026-10-01"],
      filters: [
        ["is", "visit:country", ["CN"]],
        ["is", "visit:os", ["Android"]],
      ],
      order_by: [["visitors", "desc"]],
      pagination: { limit: 1, offset: 0 },
      include: { imports: false, total_rows: true },
    };
    const native = await store.statsQuery(scope, {
        ...input,
        site_id: site.id,
      }),
      mcp = await queries.query("owner", site.id, input);
    expect(mcp.results).toEqual(native.results);
    expect(mcp.results[0]?.metrics).toEqual([2, 100, 0]);
    expect(mcp.meta.pagination).toEqual({
      limit: 1,
      offset: 0,
      total: 2,
      nextOffset: 1,
    });
    const compared = await queries.compare("owner", site.id, {
      ...input,
      pagination: { limit: 10 },
    });
    expect(compared.results.map((row) => row.dimensions[0])).toEqual([
      "/landing",
      "/checkout",
      "/previous",
    ]);
    expect(compared.results[0]?.previous).toBeNull();
    expect(compared.results[2]?.metrics).toEqual([null, null, null]);
    await expect(
      queries.query("owner", site.id, { ...input, dimensions: ["event:name"] }),
    ).rejects.toThrow();
    await expect(queries.query("outsider", site.id, input)).rejects.toThrow();
    await expect(
      queries.query("owner", site.id, {
        ...input,
        pagination: { limit: 1001 },
      }),
    ).rejects.toThrow("1000");
  } finally {
    await store.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test("analytics query concurrency is bounded and cancelled/failed calls release slots", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
      .run("owner", "Owner", "owner@test.invalid");
    const team = db.createTeam("owner", "Team"),
      site = db.createSite("owner", team.id, "budget.test", "UTC");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queries = new AnalyticsQueryService(db, async () => {
      await gate;
      return {
        results: [{ dimensions: [], metrics: [1] }],
        meta: { total_rows: 1 },
      };
    });
    const input = { metrics: ["visitors"], date_range: "day" };
    const pending = [
      queries.query("owner", site.id, input),
      queries.query("owner", site.id, input),
    ];
    await expect(queries.query("owner", site.id, input)).rejects.toThrow(
      "budget",
    );
    release();
    await Promise.all(pending);
    const controller = new AbortController();
    controller.abort();
    await expect(
      queries.query("owner", site.id, input, controller.signal),
    ).rejects.toThrow("cancelled");
    expect((await queries.query("owner", site.id, input)).results).toHaveLength(
      1,
    );

    // compare() runs current then previous under ONE site concurrency slot,
    // so concurrent query()+compare() or compare()+compare() succeed within perSiteConcurrency (2),
    // while a 3rd concurrent request on the same site still hits 429.
    let releaseCompare!: () => void;
    const compareGate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });
    const compareQueries = new AnalyticsQueryService(db, async () => {
      await compareGate;
      return {
        results: [{ dimensions: ["/home"], metrics: [1] }],
        meta: { total_rows: 1 },
      };
    });
    const compareInput = { metrics: ["visitors"], dimensions: ["event:page"], date_range: "day" };
    const queryPromise = compareQueries.query("owner", site.id, compareInput);
    const comparePromise = compareQueries.compare("owner", site.id, compareInput);
    await expect(
      compareQueries.query("owner", site.id, compareInput),
    ).rejects.toThrow("budget");
    releaseCompare();
    const [qRes, cRes] = await Promise.all([queryPromise, comparePromise]);
    expect(qRes.results).toHaveLength(1);
    expect(cRes.results).toHaveLength(1);

    // The slot stands for one analytics request at a time, and a failed first range never starts the second.
    let active = 0, peak = 0, calls = 0, fail = false;
    const counted = new AnalyticsQueryService(db, async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await Bun.sleep(1);
      active--;
      if (fail) throw new Error("upstream");
      return { results: [], meta: { total_rows: 0 } };
    });
    await Promise.all([1, 2].map(() => counted.compare("owner", site.id, compareInput)));
    expect({ peak, calls }).toEqual({ peak: 2, calls: 4 });
    fail = true;
    calls = 0;
    await expect(counted.compare("owner", site.id, compareInput)).rejects.toThrow("upstream");
    await Bun.sleep(5);
    expect({ calls, active }).toEqual({ calls: 1, active: 0 });
  } finally {
    db.close();
  }
});
