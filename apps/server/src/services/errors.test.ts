import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase, createSegment, setTeamTwoFactorRequirement } from "@evumi/db";
import { defaultPublicSettings, type ErrorIssueDetail, type ErrorsReport, type PublicSettings } from "@evumi/shared";
import { errorHandler } from "../middleware/error-handler";
import { reportsModule } from "../module/reports";
import type { AnalyticsClient } from "./analytics";
import type { ServerServices } from "./index";
import { ReportService } from "./reports";
import { userPrincipal, type ReportPrincipal } from "./report-principal";

const START = Date.UTC(2026, 2, 1), END = Date.UTC(2026, 2, 29);
const range = { start: START, end: END };
const FP = "0123456789abcdef";
const list: ErrorsReport = {
  trendBuckets: 24, total: 1, hasMore: false, releases: ["1.0.0"],
  summary: { occurrences: 3, visitors: 2, issues: 1, noise: { extension: 0, opaque: 1 }, trend: new Array(24).fill(0) },
  issues: [{ fingerprint: FP, type: "TypeError", message: "x is not a function", origin: "own", release: "1.0.0", occurrences: 3, visitors: 2, firstSeen: START, lastSeen: END - 1, trend: new Array(24).fill(0) }],
};
const detail: ErrorIssueDetail = {
  trendBuckets: 24, issue: list.issues[0]!, frames: ["pay /app.js:3:9"], recent: [],
  breakdowns: { page: [], browser: [], os: [], device: [], release: [] },
};

const dbs: ControlDatabase[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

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
    return structuredClone(path === "/errors" ? list : detail);
  }) as AnalyticsClient;
  const reports = new ReportService(db, analytics);
  const refusal = async (work: () => unknown) => {
    try { await work(); } catch (error) { return error as { status?: number; code?: string; message: string }; }
    throw new Error("Expected a refusal");
  };
  return { db, team, site, shared, publish, calls, analytics, reports, refusal };
}

describe("error report authorization", () => {
  test("a member reads the list and an issue; tenant scope comes from the authorized site, never from the body", async () => {
    const { reports, calls, site, team } = fixture();
    expect(await reports.errors(userPrincipal("viewer"), site.id, {
      ...range, interval: "day", teamId: "another-team", siteId: "another-site", timezone: "Asia/Tokyo", sql: "SELECT 1",
      sort: "lastSeen", direction: "asc", limit: 10, offset: 20, search: "pay", release: "1.0.0", origin: "own",
      filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }],
    })).toEqual(list);
    expect(calls[0]!.path).toBe("/errors");
    expect(calls[0]!.payload).toMatchObject({ teamId: team.id, siteId: site.id, timezone: "America/New_York", start: START, end: END, filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }] });
    expect(calls[0]!.payload.options).toEqual({ sort: "lastSeen", direction: "asc", limit: 10, offset: 20, search: "pay", release: "1.0.0", origin: "own" });
    expect(calls[0]!.payload.interval).toBeUndefined();
    expect(calls[0]!.payload.sql).toBeUndefined();

    expect(await reports.errorIssue(userPrincipal("viewer"), site.id, { ...range, fingerprint: FP, teamId: "x" })).toEqual(detail);
    expect(calls[1]!.path).toBe("/errors/issue");
    expect(calls[1]!.payload).toMatchObject({ teamId: team.id, siteId: site.id, fingerprint: FP });
  });

  test("invalid options and fingerprints are refused before the analytics process is asked", async () => {
    const { reports, calls, site, refusal } = fixture();
    const owner = userPrincipal("owner");
    for (const body of [
      { ...range, sort: "random" }, { ...range, direction: "sideways" }, { ...range, limit: 1000 }, { ...range, limit: 0 }, { ...range, offset: -1 },
      { ...range, search: 7 }, { ...range, search: "x".repeat(201) }, { ...range, origin: "extension" }, { ...range, origin: "nowhere" }, { ...range, release: 3 }, { start: END, end: START },
      { ...range, filters: [{ dimension: "sql", operator: "is", values: ["1"] }] },
    ]) expect((await refusal(() => reports.errors(owner, site.id, body))).status, JSON.stringify(body)).toBe(400);
    for (const fingerprint of [undefined, "", "xyz", "0123456789ABCDEF", "0123456789abcde", "0000000000000000", "0123456789abcdef'; DROP TABLE events; --", 7])
      expect((await refusal(() => reports.errorIssue(owner, site.id, { ...range, fingerprint }))).status, String(fingerprint)).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("a guest reads only the site they were granted; outsiders and anonymous readers get nothing", async () => {
    const { reports, calls, site, shared, refusal } = fixture();
    expect(await reports.errors(userPrincipal("guest"), site.id, range)).toEqual(list);
    expect(calls).toHaveLength(1);
    expect((await refusal(() => reports.errors(userPrincipal("guest"), shared.id, range))).status).toBe(404);
    expect((await refusal(() => reports.errors(userPrincipal("outsider"), site.id, range))).status).toBe(404);
    expect((await refusal(() => reports.errorIssue(userPrincipal("outsider"), site.id, { ...range, fingerprint: FP }))).status).toBe(404);
    expect((await refusal(() => reports.errors(userPrincipal(null), site.id, range))).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  test("an integration grant reads its own sites only", async () => {
    const { reports, site, shared, team, refusal } = fixture();
    const grant: ReportPrincipal = { kind: "grant", grantId: "g1", teamId: team.id, siteIds: [site.id], scopes: ["analytics:read"] };
    expect(await reports.errors(grant, site.id, range)).toEqual(list);
    expect(await reports.errorIssue(grant, site.id, { ...range, fingerprint: FP })).toEqual(detail);
    expect((await refusal(() => reports.errors(grant, shared.id, range))).status).toBe(404);
  });

  test("a public share page never reads errors, with every section on, for visitors and for non-member readers", async () => {
    const { reports, calls, shared, publish, refusal } = fixture();
    publish({ sections: Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) as PublicSettings["sections"] });
    for (const reader of [null, "outsider"]) {
      expect((await refusal(() => reports.errors(userPrincipal(reader), shared.id, range))).status).toBe(404);
      expect((await refusal(() => reports.errorIssue(userPrincipal(reader), shared.id, { ...range, fingerprint: FP }))).status).toBe(404);
    }
    expect(calls).toHaveLength(0);
    // A member of the team still reads their own site's errors.
    expect(await reports.errors(userPrincipal("owner"), shared.id, range)).toEqual(list);
  });

  test("the public report policy itself refuses errors, whatever section is on", async () => {
    const { shared, publish } = fixture();
    publish({ sections: Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) as PublicSettings["sections"] });
    const { authorizePublicReport } = await import("./public-reports");
    const publicSite = { ...shared, publicAccess: true, publicSettings: { ...defaultPublicSettings(), sections: Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) as PublicSettings["sections"] } };
    for (const report of ["errors", "error-issue"]) expect(() => authorizePublicReport(publicSite as never, { report })).toThrow("This report is not public");
  });

  test("a member the team's two-factor requirement locks out is refused, and cannot fall back to the public site", async () => {
    const { db, reports, calls, team, site, shared, publish, refusal } = fixture();
    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='owner'").run();
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    for (const reader of ["viewer", "guest"]) {
      expect(await refusal(() => reports.errors(userPrincipal(reader), site.id, range))).toMatchObject({ status: 403, code: "two_factor_required" });
      expect(await refusal(() => reports.errorIssue(userPrincipal(reader), site.id, { ...range, fingerprint: FP }))).toMatchObject({ status: 403, code: "two_factor_required" });
    }
    publish({ sections: { vitals: true } });
    expect((await refusal(() => reports.errors(userPrincipal("viewer"), shared.id, range))).status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(await reports.errors(userPrincipal("owner"), site.id, range)).toEqual(list);
    // Enrolling restores access.
    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='viewer'").run();
    expect(await reports.errors(userPrincipal("viewer"), site.id, range)).toEqual(list);
  });

  test("saved segments expand for members before the query leaves the app", async () => {
    const { db, reports, calls, site } = fixture();
    const segment = createSegment(db, "owner", site.id, { name: "Mobile", type: "site", filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }] });
    await reports.errors(userPrincipal("owner"), site.id, { ...range, filters: [{ dimension: "segment", operator: "is", values: [segment.id] }] });
    expect(calls[0]!.payload.filters).toEqual([{ dimension: "device", operator: "is", values: ["Mobile"] }]);
  });
});

describe("error report routes", () => {
  test("the routes use the session and the console's error codes; public share pages cannot read them", async () => {
    const { db, analytics, calls, team, site, shared, publish } = fixture();
    let session: string | null = "viewer";
    const auth = { api: { getSession: async () => (session ? { user: { id: session } } : null) } };
    const app = new Elysia({ aot: false }).use(errorHandler()).use(reportsModule({ auth, db, analytics } as unknown as ServerServices));
    const post = async (path: string, body: unknown) => {
      const response = await app.handle(new Request(`http://localhost/sites/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    expect(await post(`${site.id}/reports/errors`, { ...range, limit: 5 })).toEqual({ status: 200, body: list });
    expect(await post(`${site.id}/reports/errors/issue`, { ...range, fingerprint: FP })).toEqual({ status: 200, body: detail });
    expect((await post(`${site.id}/reports/errors`, { ...range, limit: 500 })).status).toBe(400);
    expect((await post(`${site.id}/reports/errors/issue`, range)).status).toBe(400);
    expect(calls.map((c) => c.path)).toEqual(["/errors", "/errors/issue"]);

    session = null;
    expect((await post(`${site.id}/reports/errors`, range)).status).toBe(404);
    publish({ sections: Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) as PublicSettings["sections"] });
    expect((await post(`${shared.id}/reports/errors`, range)).status).toBe(404);
    session = "outsider";
    expect((await post(`${shared.id}/reports/errors/issue`, { ...range, fingerprint: FP })).status).toBe(404);

    db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='owner'").run();
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    session = "viewer";
    const locked = await post(`${site.id}/reports/errors`, range);
    expect([locked.status, locked.body.code]).toEqual([403, "two_factor_required"]);
    expect(calls).toHaveLength(2);
  });
});
