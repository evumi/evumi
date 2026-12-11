import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase, createSegment, setTeamTwoFactorRequirement } from "@evumi/db";
import { defaultPublicSettings, type PublicSettings, type WebVitalsBreakdown, type WebVitalsReport } from "@evumi/shared";
import { errorHandler } from "../middleware/error-handler";
import { reportsModule } from "../module/reports";
import type { AnalyticsClient } from "./analytics";
import type { ServerServices } from "./index";
import { ReportService } from "./reports";
import { userPrincipal, type ReportPrincipal } from "./report-principal";

const START = Date.UTC(2026, 2, 1), END = Date.UTC(2026, 2, 29);
const range = { start: START, end: END };
const summary: WebVitalsReport = {
  minSamples: 20,
  metrics: [{ metric: "LCP", samples: 40, p75: 2510, rating: "needs-improvement", good: 20, needsImprovement: 15, poor: 5 }],
  series: [],
};
const ranking: WebVitalsBreakdown = {
  minSamples: 20, dimension: "page", metric: "LCP", total: 1, hasMore: false,
  rows: [{ name: "/pricing", samples: 40, p75: 2510, rating: "needs-improvement", good: 20, needsImprovement: 15, poor: 5 }],
};

const dbs: ControlDatabase[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

/** A team with a private and a shared site, a viewer, a guest granted the private site, and an outsider. */
function fixture() {
  const db = new ControlDatabase(":memory:");
  dbs.push(db);
  for (const id of ["owner", "viewer", "guest", "outsider"])
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)").run(id, id, `${id}@example.test`);
  const team = db.createTeam("owner", "Team");
  for (const [id, role] of [["viewer", "viewer"], ["guest", "guest"]] as const)
    db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)").run(team.id, id, role);
  const site = db.createSite("owner", team.id, "private.test", "America/New_York"), shared = db.createSite("owner", team.id, "public.test", "UTC");
  db.sqlite.query("INSERT INTO site_grants VALUES (?,?,'viewer')").run(site.id, "guest");
  const publish = (changes: Partial<Omit<PublicSettings, "sections">> & { sections?: Partial<PublicSettings["sections"]> } = {}) => {
    const base = defaultPublicSettings();
    db.setSiteVisibility("owner", shared.id, true, { ...base, ...changes, sections: { ...base.sections, ...changes.sections } });
  };
  const calls: { path: string; payload: Record<string, any> }[] = [];
  const analytics = (async (path: string, payload?: unknown) => {
    calls.push({ path, payload: payload as Record<string, any> });
    return structuredClone(path === "/web-vitals" ? summary : ranking);
  }) as AnalyticsClient;
  const reports = new ReportService(db, analytics);
  const refusal = async (work: () => unknown) => {
    try { await work(); } catch (error) { return error as { status?: number; code?: string; message: string }; }
    throw new Error("Expected a refusal");
  };
  return { db, team, site, shared, publish, calls, analytics, reports, refusal };
}

describe("Web Vitals report authorization", () => {
  test("a member reads the report; tenant scope comes from the authorized site, never from the body", async () => {
    const { reports, calls, site, team } = fixture();
    expect(await reports.webVitals(userPrincipal("viewer"), site.id, {
      ...range, interval: "day", teamId: "another-team", siteId: "another-site", timezone: "Asia/Tokyo",
      filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }],
    })).toEqual(summary);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/web-vitals");
    expect(calls[0]!.payload).toMatchObject({
      teamId: team.id, siteId: site.id, timezone: "America/New_York", start: START, end: END, interval: "day",
      filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }],
    });

    // The caller's route or tool fixes the dimension; a dimension in the body changes nothing.
    expect(await reports.webVitalsBreakdown(userPrincipal("viewer"), site.id, {
      ...range, dimension: "city", metric: "INP", sort: "samples", direction: "asc", limit: 10, offset: 20, search: "/pri",
      interval: "minute", sql: "SELECT 1", options: { dimension: "city" },
    }, "page")).toEqual(ranking);
    expect(calls[1]!.path).toBe("/web-vitals/breakdown");
    expect(calls[1]!.payload).toMatchObject({ teamId: team.id, siteId: site.id, timezone: "America/New_York" });
    // Only validated ranking options are forwarded; the client's own keys are dropped.
    expect(calls[1]!.payload.options).toEqual({ dimension: "page", metric: "INP", sort: "samples", direction: "asc", limit: 10, offset: 20, search: "/pri" });
    expect(calls[1]!.payload.interval).toBeUndefined();
    expect(calls[1]!.payload.sql).toBeUndefined();
  });

  test("invalid ranking options and ranges are refused before the analytics process is asked", async () => {
    const { reports, calls, site, refusal } = fixture();
    const owner = userPrincipal("owner");
    for (const body of [
      { ...range, metric: "FID" }, { ...range, sort: "visitors" }, { ...range, limit: 1000 }, { ...range, direction: "sideways" },
      { ...range, search: 7 }, { start: END, end: START },
    ]) expect((await refusal(() => reports.webVitalsBreakdown(owner, site.id, body, "page"))).status).toBe(400);
    for (const dimension of ["city", "prop:plan", "pathname; DROP TABLE events"])
      expect((await refusal(() => reports.webVitalsBreakdown(owner, site.id, range, dimension as "page"))).status).toBe(400);
    expect((await refusal(() => reports.webVitals(owner, site.id, { start: END, end: START }))).status).toBe(400);
    expect((await refusal(() => reports.webVitals(owner, site.id, { ...range, interval: "week" }))).status).toBe(400);
    expect((await refusal(() => reports.webVitals(owner, site.id, { ...range, filters: [{ dimension: "sql", operator: "is", values: ["1"] }] }))).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("a guest reads only the site they were granted; outsiders and anonymous readers get nothing from a private site", async () => {
    const { reports, calls, site, shared, refusal } = fixture();
    expect(await reports.webVitals(userPrincipal("guest"), site.id, range, true)).toEqual(summary);
    expect(await reports.webVitalsBreakdown(userPrincipal("guest"), site.id, range, "country", true)).toEqual(ranking);
    expect(calls).toHaveLength(2);
    // The same team's other site is not theirs, with or without public fallback.
    for (const allowPublic of [false, true]) {
      expect((await refusal(() => reports.webVitals(userPrincipal("guest"), shared.id, range, allowPublic))).status).toBe(404);
      expect((await refusal(() => reports.webVitals(userPrincipal("outsider"), site.id, range, allowPublic))).status).toBe(404);
      expect((await refusal(() => reports.webVitalsBreakdown(userPrincipal("outsider"), site.id, range, "page", allowPublic))).status).toBe(404);
    }
    expect((await refusal(() => reports.webVitals(userPrincipal(null), site.id, range, true))).status).toBe(401);
    expect((await refusal(() => reports.webVitals(userPrincipal(null), site.id, range))).status).toBe(404);
    expect(calls).toHaveLength(2);
  });

  test("an integration grant reads its own sites only", async () => {
    const { reports, site, shared, team, refusal } = fixture();
    const grant: ReportPrincipal = { kind: "grant", grantId: "g1", teamId: team.id, siteIds: [site.id], scopes: ["analytics:read"] };
    expect(await reports.webVitals(grant, site.id, range)).toEqual(summary);
    expect((await refusal(() => reports.webVitals(grant, shared.id, range))).status).toBe(404);
  });

  test("a public share page shows Web Vitals only after the section is enabled", async () => {
    const { reports, calls, shared, publish, refusal } = fixture();
    publish();
    // Sites that were already public never start publishing the new report by themselves.
    expect(defaultPublicSettings().sections.vitals).toBe(false);
    for (const reader of [null, "outsider", "guest"]) {
      expect(await refusal(() => reports.webVitals(userPrincipal(reader), shared.id, range, true))).toMatchObject({ status: 403, message: "This report is not public" });
      expect((await refusal(() => reports.webVitalsBreakdown(userPrincipal(reader), shared.id, range, "device", true))).status).toBe(403);
    }
    expect(calls).toHaveLength(0);

    publish({ sections: { vitals: true } });
    expect(await reports.webVitals(userPrincipal(null), shared.id, range, true)).toEqual(summary);
    expect(await reports.webVitalsBreakdown(userPrincipal("outsider"), shared.id, range, "page", true)).toEqual(ranking);
    expect(calls).toHaveLength(2);
    // Session-only callers (MCP) never fall back to the public policy.
    expect((await refusal(() => reports.webVitals(userPrincipal("outsider"), shared.id, range))).status).toBe(404);
  });

  test("public rankings and filters stay inside the sections the administrator published", async () => {
    const { db, reports, calls, shared, publish, refusal } = fixture();
    const segment = createSegment(db, "owner", shared.id, { name: "Mobile", type: "site", filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }] });
    publish({ hidePaths: true, sections: { vitals: true, devices: false } });
    const anonymous = userPrincipal(null);
    // Page names are hidden, so pages can be neither ranked nor filtered.
    expect(await refusal(() => reports.webVitalsBreakdown(anonymous, shared.id, range, "page", true))).toMatchObject({ status: 403, message: "This dimension is not public" });
    expect((await refusal(() => reports.webVitals(anonymous, shared.id, { ...range, filters: [{ dimension: "page", operator: "is", values: ["/secret"] }] }, true))).status).toBe(403);
    // The devices section is off: no device or browser ranking, no device filter.
    for (const dimension of ["device", "browser"] as const)
      expect((await refusal(() => reports.webVitalsBreakdown(anonymous, shared.id, range, dimension, true))).status).toBe(403);
    expect((await refusal(() => reports.webVitals(anonymous, shared.id, { ...range, filters: [{ dimension: "browser", operator: "is", values: ["Safari"] }] }, true))).status).toBe(403);
    // Saved segments are member data.
    expect((await refusal(() => reports.webVitals(anonymous, shared.id, { ...range, filters: [{ dimension: "segment", operator: "is", values: [segment.id] }] }, true))).status).toBe(404);
    expect(calls).toHaveLength(0);
    // Geography is still published. The answer passes the public projection like every other
    // card: while paths are hidden, anything shaped like a path leaves masked.
    const countries = await reports.webVitalsBreakdown(anonymous, shared.id, range, "country", true) as WebVitalsBreakdown;
    expect(countries.rows).toEqual([{ ...ranking.rows[0]!, name: "***" }]);
    expect(await reports.webVitals(anonymous, shared.id, { ...range, filters: [{ dimension: "country", operator: "is", values: ["DE"] }] }, true)).toEqual(summary);

    // Members keep the full report and their segments, expanded before the query leaves the app.
    expect(await reports.webVitalsBreakdown(userPrincipal("owner"), shared.id, { ...range, filters: [{ dimension: "segment", operator: "is", values: [segment.id] }] }, "page", true)).toEqual(ranking);
    expect(calls.at(-1)!.payload.filters).toEqual([{ dimension: "device", operator: "is", values: ["Mobile"] }]);
  });

  test("a member the team's two-factor requirement locks out is refused, and reads a public site as a visitor", async () => {
    const { db, reports, calls, team, site, shared, publish, refusal } = fixture();
    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='owner'").run();
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    for (const reader of ["viewer", "guest"]) for (const allowPublic of [false, true]) {
      expect(await refusal(() => reports.webVitals(userPrincipal(reader), site.id, range, allowPublic))).toMatchObject({ status: 403, code: "two_factor_required" });
      expect(await refusal(() => reports.webVitalsBreakdown(userPrincipal(reader), site.id, range, "page", allowPublic))).toMatchObject({ status: 403, code: "two_factor_required" });
    }
    expect(calls).toHaveLength(0);
    // The enrolled owner is unaffected.
    expect(await reports.webVitals(userPrincipal("owner"), site.id, range)).toEqual(summary);

    // On a shared site the locked member gets exactly the public policy: nothing until the section is on.
    publish();
    expect((await refusal(() => reports.webVitals(userPrincipal("viewer"), shared.id, range, true))).status).toBe(403);
    publish({ hidePaths: true, sections: { vitals: true } });
    expect(await reports.webVitals(userPrincipal("viewer"), shared.id, range, true)).toEqual(summary);
    expect((await refusal(() => reports.webVitalsBreakdown(userPrincipal("viewer"), shared.id, range, "page", true))).status).toBe(403);
    // Enrolling restores member access, including the page ranking.
    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='viewer'").run();
    expect(await reports.webVitalsBreakdown(userPrincipal("viewer"), shared.id, range, "page", true)).toEqual(ranking);
    expect(await reports.webVitals(userPrincipal("viewer"), site.id, range)).toEqual(summary);
  });
});

describe("Web Vitals report routes", () => {
  test("the card routes use the session, the public policy and the console's error codes", async () => {
    const { db, analytics, calls, team, site, shared, publish } = fixture();
    let session: string | null = "viewer";
    const auth = { api: { getSession: async () => (session ? { user: { id: session } } : null) } };
    const app = new Elysia({ aot: false }).use(errorHandler()).use(reportsModule({ auth, db, analytics } as unknown as ServerServices));
    const post = async (path: string, body: unknown) => {
      const response = await app.handle(new Request(`http://localhost/sites/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    expect(await post(`${site.id}/reports/web-vitals`, { ...range, interval: "day" })).toEqual({ status: 200, body: summary });
    // Every ranking is a fixed resource: the path names the dimension and the body cannot change it.
    expect(await post(`${site.id}/reports/web-vitals/browsers`, { ...range, dimension: "page", report: "overview" })).toEqual({ status: 200, body: ranking });
    expect(calls.map((c) => c.path)).toEqual(["/web-vitals", "/web-vitals/breakdown"]);
    expect(calls[1]!.payload.options.dimension).toBe("browser");
    for (const [path, dimension] of [["pages", "page"], ["devices", "device"], ["countries", "country"]] as const) {
      expect((await post(`${site.id}/reports/web-vitals/${path}`, range)).status).toBe(200);
      expect(calls.at(-1)!.payload.options.dimension).toBe(dimension);
    }
    calls.length = 2;
    for (const path of ["breakdown", "regions", "cities"]) expect((await post(`${site.id}/reports/web-vitals/${path}`, range)).status).toBe(404);
    expect((await post(`${site.id}/reports/web-vitals/pages`, { ...range, metric: "FID" })).status).toBe(400);

    session = null;
    expect((await post(`${site.id}/reports/web-vitals`, range)).status).toBe(401);
    publish();
    expect((await post(`${shared.id}/reports/web-vitals`, range)).status).toBe(403);
    publish({ sections: { vitals: true } });
    expect(await post(`${shared.id}/reports/web-vitals`, range)).toEqual({ status: 200, body: summary });

    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='owner'").run();
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    session = "viewer";
    const locked = await post(`${site.id}/reports/web-vitals`, range);
    expect([locked.status, locked.body.code]).toEqual([403, "two_factor_required"]);
    expect(calls).toHaveLength(3);
  });
});
