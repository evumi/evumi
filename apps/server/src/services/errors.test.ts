import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { AnalyticsStore } from "@evumi/analytics";
import { ControlDatabase, createSegment, setTeamTwoFactorRequirement } from "@evumi/db";
import { ERROR_LIMITS, defaultPublicSettings, type ErrorIssueDetail, type ErrorsReport, type PublicSettings, type Receipt } from "@evumi/shared";
import { errorHandler } from "../middleware/error-handler";
import { reportsModule } from "../module/reports";
import type { AnalyticsClient } from "./analytics";
import type { ServerServices } from "./index";
import { createIngestService, localIngestSource } from "./ingest";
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

describe("public share isolation and server-side error scrubbing", () => {
  test("public share visitors cannot extract JavaScript Error stacks/messages or Web Vitals via property-values or session timelines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-pub-err-"));
    const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
    const { db, shared, publish } = fixture();
    try {
      // Enable every public section EXCEPT vitals first.
      const allOn = Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) as PublicSettings["sections"];
      publish({ sections: { ...allOn, vitals: false } });
      const at = START + 3_600_000;
      const base: Omit<Receipt, "id" | "sequence" | "name" | "props" | "receivedAt" | "interactive"> = {
        teamId: shared.teamId, siteId: shared.id, visitorId: "v1", previousVisitorId: "v1",
        hostname: shared.domain, pathname: "/app", referrer: "", source: "", scrollDepth: null,
        engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
        browser: "Chrome", os: "Mac", device: "Desktop", country: "US", revenue: null,
      };
      await store.ingest({
        id: crypto.randomUUID(),
        teamId: shared.teamId,
        events: [
          { ...base, id: crypto.randomUUID(), sequence: "1", receivedAt: at, name: "pageview", interactive: true, props: {} },
          { ...base, id: crypto.randomUUID(), sequence: "2", receivedAt: at + 1000, name: "JavaScript Error", interactive: false, props: { fingerprint: FP, origin: "own", source: "window", type: "TypeError", message: "internal token leak", stack: "secretFn /internal/admin.js:42:7" } },
          { ...base, id: crypto.randomUUID(), sequence: "3", receivedAt: at + 2000, name: "Web Vitals", interactive: false, props: { metric: "LCP", value: "1800", rating: "good", path: "/app" } },
        ],
      });
      const analytics = (async (path: string, payload?: any) => {
        if (path === "/breakdown") return store.breakdown(payload, payload.dimension, payload.limit, payload.search, payload.offset, payload);
        if (path === "/properties") return store.properties(payload);
        if (path === "/details") return store.details(payload, payload.options);
        if (path === "/session-timeline") return store.sessionTimeline(payload, payload.sessionId);
        if (path === "/explore") return store.explore(payload, payload.journey);
        throw new Error(`Unexpected path: ${path}`);
      }) as AnalyticsClient;
      const reports = new ReportService(db, analytics);
      const anon = userPrincipal(null);

      // Property values and property keys leak nothing from JavaScript Error or Web Vitals.
      expect(await reports.properties(anon, shared.id, range, true)).toEqual([]);
      expect((await reports.propertyValues(anon, shared.id, { ...range, property: "stack" }, true)).rows.filter((r: { missing?: boolean }) => !r.missing)).toEqual([]);
      expect((await reports.propertyValues(anon, shared.id, { ...range, property: "message" }, true)).rows.filter((r: { missing?: boolean }) => !r.missing)).toEqual([]);
      expect((await reports.propertyValues(anon, shared.id, { ...range, property: "metric" }, true)).rows.filter((r: { missing?: boolean }) => !r.missing)).toEqual([]);

      // Sessions detail + timeline leak no JavaScript Error or Web Vitals entries.
      const sessions = await reports.details(anon, shared.id, range, "sessions", true);
      expect(sessions.rows).toHaveLength(1);
      const timeline = await reports.sessionTimeline(anon, shared.id, { ...range, sessionId: sessions.rows[0]!.id }, true);
      expect(timeline.map((e: { name: string }) => e.name)).toEqual(["pageview"]);
      expect(JSON.stringify(timeline)).not.toContain("secretFn");
      expect(JSON.stringify(timeline)).not.toContain("internal token leak");
      expect(JSON.stringify(timeline)).not.toContain("Web Vitals");
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("POST /api/event enforces non-interactive, prop caps and PII scrubbing on JavaScript Error and Web Vitals", async () => {
    const { db, site } = fixture();
    const enqueued: Receipt[] = [];
    const ingest = createIngestService({
      config: { authSecret: "test-secret-012345678901234567890123" } as ServerServices["config"],
      source: localIngestSource(db),
      queue: { enqueue: async (items: Receipt[]) => { enqueued.push(...items); } },
      bots: undefined,
      getPeer: () => "198.51.100.10",
      classifier: { classify: async () => ({ bot: false }) } as unknown as ServerServices["classifier"],
    });
    const send = (payload: Record<string, unknown>) =>
      ingest(new Request("http://localhost/api/event", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
        body: JSON.stringify(payload),
      }));

    await send({
      n: "JavaScript Error",
      d: site.domain,
      u: `https://${site.domain}/checkout`,
      i: true,
      p: {
        fingerprint: FP,
        origin: "own",
        source: "window",
        type: "Error",
        message: `user alice@corp.test card 4111-1111-1111-1111 ip 203.0.113.5 ${"x".repeat(600)}`,
        stack: Array.from({ length: 10 }, (_, i) => `fn${i} file:///Users/alice/app.js?token=secret:${i}:1`).join("\n"),
        release: `v1.0.0-${"r".repeat(200)}`,
      },
    });
    await send({
      n: "Web Vitals",
      d: site.domain,
      u: `https://${site.domain}/checkout`,
      i: true,
      p: { metric: "LCP", value: "1200" },
    });

    expect(enqueued).toHaveLength(2);
    const err = enqueued[0]!;
    expect(err.interactive).toBe(false);
    expect(err.props.message!.length).toBeLessThanOrEqual(ERROR_LIMITS.messageChars);
    expect(err.props.message).not.toContain("alice@corp.test");
    expect(err.props.message).not.toContain("4111-1111-1111-1111");
    expect(err.props.message).not.toContain("203.0.113.5");
    expect(err.props.stack!.split("\n").length).toBeLessThanOrEqual(ERROR_LIMITS.frames);
    expect(Buffer.byteLength(err.props.stack!, "utf8")).toBeLessThanOrEqual(ERROR_LIMITS.stackBytes);
    expect(err.props.stack).not.toContain("/Users/alice");
    expect(err.props.stack).not.toContain("token=secret");
    expect(err.props.release!.length).toBeLessThanOrEqual(ERROR_LIMITS.releaseChars);
    expect(enqueued[1]!.interactive).toBe(false);
  });
});
