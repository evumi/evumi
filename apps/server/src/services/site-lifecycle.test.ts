import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { ControlDatabase, createSegment, savePreferences, sitePreferences } from "@evumi/db";
import { readBundle, schemas } from "@evumi/imports";
import { HttpError } from "@evumi/shared";
import { setSiteRetentionDays } from "../../../../packages/db/src/site-lifecycle";
import { lifecycleModule } from "../module/lifecycle";
import type { ServerServices } from "./index";
import type { AnalyticsClient } from "./analytics";
import {
  buildZipArchive,
  crc32,
  createSiteLifecycleService,
} from "./site-lifecycle";

const dbs: ControlDatabase[] = [];
const dirs: string[] = [];

function openDb() {
  const db = new ControlDatabase(":memory:");
  dbs.push(db);
  return db;
}

function seedUser(db: ControlDatabase, id: string, email: string) {
  const now = Date.now();
  db.sqlite
    .query(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    )
    .run(id, id, email, now, now);
}

function addMember(
  db: ControlDatabase,
  teamId: string,
  userId: string,
  role: "admin" | "editor" | "viewer" | "guest",
) {
  db.sqlite
    .query(
      "INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,?)",
    )
    .run(teamId, userId, role, Date.now());
}

afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("apps/server site-lifecycle service", () => {
  test("enforces role permissions for delete, retention, and exports (never allows public/outsider access)", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    seedUser(db, "admin-1", "admin@example.com");
    seedUser(db, "editor-1", "editor@example.com");
    seedUser(db, "viewer-1", "viewer@example.com");
    seedUser(db, "guest-ed", "guest@example.com");
    seedUser(db, "outsider-1", "outsider@example.com");

    const team = db.createTeam("owner-1", "Acme");
    addMember(db, team.id, "admin-1", "admin");
    addMember(db, team.id, "editor-1", "editor");
    addMember(db, team.id, "viewer-1", "viewer");
    addMember(db, team.id, "guest-ed", "guest");

    const site = db.createSite("owner-1", team.id, "app.example.com", "UTC");
    // Make site public to verify outsiders STILL cannot export or mutate!
    db.setSiteVisibility("owner-1", site.id, true);
    db.sqlite
      .query("INSERT INTO site_grants VALUES (?,?,?)")
      .run(site.id, "guest-ed", "editor");

    const calls: Array<{ path: string; payload: unknown }> = [];
    const analytics = (async (path: string, payload?: unknown) => {
      calls.push({ path, payload });
      if (path === "/lifecycle/delete-site") {
        return { events: 10, sessions: 4, bots: 2 };
      }
      if (path === "/lifecycle/prune-retention") {
        return {
          siteId: site.id,
          cutoff: 1000,
          deletedEvents: 3,
          deletedSessions: 1,
          deletedBots: 0,
        };
      }
      if (path === "/lifecycle/export-events") {
        return {
          siteId: site.id,
          format: "csv",
          rows: 1,
          truncated: false,
          content: "id,name\r\ne1,pageview\r\n",
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({ db, analytics });

    // Non-admins cannot mutate retention
    expect(() => service.updateRetention("editor-1", site.id, 90)).toThrow(HttpError);
    expect(() => service.updateRetention("viewer-1", site.id, 90)).toThrow(HttpError);
    expect(() => service.updateRetention("guest-ed", site.id, 90)).toThrow(HttpError);
    expect(() => service.updateRetention("outsider-1", site.id, 90)).toThrow(HttpError);

    // Outsider cannot read retention or export even when site is public
    expect(() => service.getRetention("outsider-1", site.id)).toThrow(HttpError);
    await expect(
      service.exportRawEvents("outsider-1", site.id, {}, "csv"),
    ).rejects.toThrow(HttpError);

    // Viewer CAN read retention and export raw events
    expect(service.getRetention("viewer-1", site.id).retentionDays).toBeNull();
    const exported = await service.exportRawEvents("viewer-1", site.id, {}, "csv");
    expect(exported.rows).toBe(1);
    expect(exported.content.startsWith("\ufeff")).toBe(true);

    // Admin CAN update retention and trigger manual cleanup
    const updated = service.updateRetention("admin-1", site.id, 180);
    expect(updated.retentionDays).toBe(180);
    const purged = await service.runRetentionNow("admin-1", site.id);
    expect(purged.deletedEvents).toBe(3);

    // Non-admins cannot run manual retention cleanup
    await expect(service.runRetentionNow("editor-1", site.id)).rejects.toThrow(HttpError);
    await expect(service.runRetentionNow("viewer-1", site.id)).rejects.toThrow(HttpError);

    // Non-admins cannot delete site
    await expect(
      service.deleteSite("editor-1", site.id, "app.example.com"),
    ).rejects.toThrow(HttpError);
    await expect(
      service.deleteSite("viewer-1", site.id, "app.example.com"),
    ).rejects.toThrow(HttpError);
    await expect(
      service.deleteSite("guest-ed", site.id, "app.example.com"),
    ).rejects.toThrow(HttpError);
    await expect(
      service.deleteSite("outsider-1", site.id, "app.example.com"),
    ).rejects.toThrow(HttpError);

    // Wrong domain confirmation rejected without touching analytics
    const callsBefore = calls.length;
    await expect(
      service.deleteSite("owner-1", site.id, "wrong.example.com"),
    ).rejects.toThrow("Confirmation domain does not match");
    await expect(
      service.deleteSite("owner-1", site.id, ""),
    ).rejects.toThrow("Confirmation domain does not match");
    await expect(
      service.deleteSite("owner-1", site.id, null),
    ).rejects.toThrow("Confirmation domain does not match");
    expect(calls.length).toBe(callsBefore);

    // Admin CAN delete with exact domain confirmation (case-insensitive + trimmed)
    const deleted = await service.deleteSite("admin-1", site.id, "  APP.EXAMPLE.COM ");
    expect(deleted).toEqual({
      siteId: site.id,
      teamId: team.id,
      domain: "app.example.com",
      deletedEvents: 10,
      deletedSessions: 4,
      deletedBots: 2,
    });
    expect(db.resolveDomain("app.example.com")).toBeNull();
  });

  test("deleteSite preserves control DB record if analytics purge fails, and deleteSiteByApi enforces team scope", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const teamA = db.createTeam("owner-1", "Team A");
    const teamB = db.createTeam("owner-1", "Team B");
    const siteA = db.createSite("owner-1", teamA.id, "a.example.com", "UTC");

    let failAnalytics = true;
    const collectionDuringDelete: boolean[] = [];
    const analytics = (async () => {
      collectionDuringDelete.push(sitePreferences(db, siteA.id).collectionEnabled);
      if (failAnalytics) throw new HttpError(503, "Analytics unavailable");
      return { events: 5, sessions: 2, bots: 0 };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({ db, analytics });

    await expect(
      service.deleteSite("owner-1", siteA.id, "a.example.com"),
    ).rejects.toThrow("Analytics unavailable");
    // Collection was disabled BEFORE analytics purge started, then restored on transient error!
    expect(collectionDuringDelete).toEqual([false]);
    expect(sitePreferences(db, siteA.id).collectionEnabled).toBe(true);
    // Site must still exist in control DB so user can retry
    expect(db.resolveDomain("a.example.com")?.id).toBe(siteA.id);

    // Cross-team API delete rejected with 404
    failAnalytics = false;
    collectionDuringDelete.length = 0;
    await expect(service.deleteSiteByApi(siteA.id, teamB.id)).rejects.toThrow(
      "Site not found",
    );

    // Correct-team API delete disables collection first, then purges and deletes control row
    const res = await service.deleteSiteByApi(siteA.id, teamA.id);
    expect(collectionDuringDelete).toEqual([false]);
    expect(res.deletedEvents).toBe(5);
    expect(db.resolveDomain("a.example.com")).toBeNull();
  });

  test("exportSiteZip builds a valid DEFLATE/CRC32 ZIP that round-trips cleanly through @evumi/imports readBundle", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const site = db.createSite("owner-1", team.id, "shop.example.com", "UTC");

    // Build realistic 10-file Plausible CSV payload with both large compressible content and small/empty files
    const startDate = "2026-04-01";
    const endDate = "2026-04-02";
    const suffix = "20260401_20260402";
    const files = Object.entries(schemas).map(([dataset, cols]) => {
      const header = Object.keys(cols).join(",");
      let csv = header + "\r\n";
      let rows = 0;
      if (dataset === "imported_visitors") {
        // Repeat enough rows with valid dates to exercise DEFLATE compression
        const lines: string[] = [];
        for (let i = 0; i < 20; i++) {
          lines.push(`2026-04-01,${10 + i},${12 + i},${120 + i},1,${20 + i}`);
        }
        csv += lines.join("\r\n") + "\r\n";
        rows = lines.length;
      } else if (dataset === "imported_devices") {
        csv += `2026-04-01,Desktop,10,12,120,1,20\r\n`;
        rows = 1;
      }
      return {
        filename: `${dataset}_${suffix}.csv`,
        dataset,
        startDate,
        endDate,
        rows,
        csv,
      };
    });

    const analytics = (async (path: string) => {
      expect(path).toBe("/lifecycle/export-plausible");
      return {
        siteId: site.id,
        timezone: "UTC",
        startDate,
        endDate,
        files,
      };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({ db, analytics });
    const zip = await service.exportSiteZip("owner-1", site.id, {
      start: Date.UTC(2026, 3, 1),
      end: Date.UTC(2026, 3, 3),
    });

    expect(zip.contentType).toBe("application/zip");
    expect(zip.filename).toBe("shop.example.com-plausible-export-2026-04-01_2026-04-02.zip");
    expect(zip.files).toBe(10);
    // ZIP magic bytes: PK\x03\x04
    expect(zip.bytes[0]).toBe(0x50);
    expect(zip.bytes[1]).toBe(0x4b);
    expect(zip.bytes[2]).toBe(0x03);
    expect(zip.bytes[3]).toBe(0x04);

    // Write ZIP to disk and verify round-trip through @evumi/imports readBundle() (yauzl + CRC32 + CSV schema validation!)
    const dir = mkdtempSync(join(tmpdir(), "evumi-zip-test-"));
    dirs.push(dir);
    const zipPath = join(dir, zip.filename);
    writeFileSync(zipPath, zip.bytes);

    const emittedChunks: number[] = [];
    const bundle = await readBundle(
      [{ path: zipPath, filename: zip.filename }],
      async (chunk) => {
        emittedChunks.push(chunk.rows.length);
      },
    );

    expect(bundle.files).toHaveLength(10);
    expect(bundle.rows).toBe(21);
    const visitorsParsed = bundle.files.find((f) => f.dataset === "imported_visitors")!;
    expect(visitorsParsed.rows).toBe(20);
    expect(visitorsParsed.crc32).toBe(
      crc32(Buffer.from(files.find((f) => f.dataset === "imported_visitors")!.csv, "utf8")),
    );

    // Direct test of buildZipArchive rejecting unsafe paths & duplicate names
    expect(() => buildZipArchive([{ name: "../evil.csv", data: "x" }])).toThrow(HttpError);
    expect(() =>
      buildZipArchive([
        { name: "dup.csv", data: "a" },
        { name: "dup.csv", data: "b" },
      ]),
    ).toThrow(HttpError);
  });

  test("runScheduledRetentionSweep throttles to 24h, prevents overlapping runs, and isolates per-site errors", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const siteA = db.createSite("owner-1", team.id, "a.example.com", "UTC");
    const siteB = db.createSite("owner-1", team.id, "b.example.com", "UTC");
    const siteC = db.createSite("owner-1", team.id, "c.example.com", "UTC");

    setSiteRetentionDays(db, siteA.id, 90);
    setSiteRetentionDays(db, siteB.id, 180);
    // siteC has null retention -> should NOT be swept

    let clock = Date.UTC(2026, 6, 1, 0, 0, 0);
    let releaseFirst: (() => void) | undefined;
    const prunedSites: string[] = [];

    const analytics = (async (_path: string, payload?: unknown) => {
      const p = payload as { siteId: string; retentionDays: number };
      if (p.siteId === siteA.id && !releaseFirst) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new HttpError(503, "Transient failure on siteA");
      }
      prunedSites.push(p.siteId);
      return {
        siteId: p.siteId,
        cutoff: clock - p.retentionDays * 86_400_000,
        deletedEvents: 4,
        deletedSessions: 2,
        deletedBots: 0,
      };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({
      db,
      analytics,
      now: () => clock,
      sweepIntervalMs: 86_400_000,
    });

    // Start first sweep (blocks on siteA)
    const firstPromise = service.runScheduledRetentionSweep();
    // Overlapping sweep must be skipped immediately
    const overlap = await service.runScheduledRetentionSweep();
    expect(overlap).toEqual({
      skipped: true,
      reason: "already_running",
      swept: 0,
      failed: 0,
      results: [],
    });

    // Release first sweep: siteA fails, siteB succeeds, siteC skipped
    releaseFirst!();
    const first = await firstPromise;
    expect(first.skipped).toBe(false);
    expect(first.failed).toBe(1);
    expect(first.swept).toBe(1);
    expect(prunedSites).toEqual([siteB.id]);

    // Immediate re-run within 24h is throttled
    clock += 60_000;
    const throttled = await service.runScheduledRetentionSweep();
    expect(throttled.skipped).toBe(true);
    expect(throttled.reason).toBe("interval_not_elapsed");

    // Advance clock by 24h -> next sweep executes cleanly for both siteA and siteB
    clock += 86_400_000;
    const second = await service.runScheduledRetentionSweep();
    expect(second.skipped).toBe(false);
    expect(second.failed).toBe(0);
    expect(second.swept).toBe(2);
    expect(second.results.map((r) => r.siteId).sort()).toEqual(
      [siteA.id, siteB.id].sort(),
    );
    expect(prunedSites.filter((id) => id === siteA.id)).toHaveLength(1);
    expect(prunedSites.filter((id) => id === siteB.id)).toHaveLength(2);
    expect(prunedSites.includes(siteC.id)).toBe(false);
  });

  test("runScheduledRetentionSweep does not back off 24h when all sites fail", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const siteA = db.createSite("owner-1", team.id, "outage.example.com", "UTC");
    setSiteRetentionDays(db, siteA.id, 30);

    let clock = Date.UTC(2026, 6, 1, 0, 0, 0);
    let outage = true;
    const analytics = (async () => {
      if (outage) throw new HttpError(503, "Analytics down");
      return { siteId: siteA.id, cutoff: clock, deletedEvents: 2, deletedSessions: 1, deletedBots: 0 };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({
      db,
      analytics,
      now: () => clock,
      sweepIntervalMs: 86_400_000,
    });

    const first = await service.runScheduledRetentionSweep();
    expect(first).toMatchObject({ skipped: false, swept: 0, failed: 1 });

    // 1 minute later (well within 24h), sweep retries immediately instead of skipping!
    clock += 60_000;
    outage = false;
    const retry = await service.runScheduledRetentionSweep();
    expect(retry).toMatchObject({ skipped: false, swept: 1, failed: 0 });
  });

  test("exportRawEvents forwards hiddenProperties and exportFullBreakdown injects server revenue preferences", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const site = db.createSite("owner-1", team.id, "prefs.example.com", "UTC");
    savePreferences(db, "owner-1", site.id, {
      hiddenProperties: ["internal_secret", "email"],
      reportingCurrency: "USD",
      exchangeRates: { EUR: 1.1 },
    });

    const seen: { path: string; payload: Record<string, unknown> }[] = [];
    const analytics = (async (path: string, payload?: unknown) => {
      seen.push({ path, payload: payload as Record<string, unknown> });
      if (path === "/lifecycle/export-events") {
        return { siteId: site.id, format: "csv", rows: 0, truncated: false, content: "id\r\n" };
      }
      return { siteId: site.id, dimension: "page", rows: 0, truncated: false, csv: "name\r\n" };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({ db, analytics });
    await service.exportRawEvents("owner-1", site.id, {}, "csv");
    expect(seen[0]?.path).toBe("/lifecycle/export-events");
    expect(seen[0]?.payload.hiddenProperties).toEqual(["internal_secret", "email"]);

    await service.exportFullBreakdown("owner-1", site.id, {
      dimension: "page",
      start: Date.UTC(2026, 4, 1),
      end: Date.UTC(2026, 4, 2),
      reportingCurrency: "JPY",
      exchangeRates: { USD: 999 },
    });
    expect(seen[1]?.path).toBe("/lifecycle/export-breakdown");
    expect(seen[1]?.payload.reportingCurrency).toBe("USD");
    expect(seen[1]?.payload.exchangeRates).toEqual({ EUR: 1.1 });
  });

  test("exportFullBreakdown expands saved segments and forwards bounded 50k breakdown request", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const site = db.createSite("owner-1", team.id, "docs.example.com", "UTC");
    const seg = createSegment(db, "owner-1", site.id, {
      name: "Search",
      type: "site",
      filters: [{ dimension: "source", operator: "is", values: ["Google"] }],
    });

    let forwarded: Record<string, unknown> | undefined;
    const analytics = (async (path: string, payload?: unknown) => {
      expect(path).toBe("/lifecycle/export-breakdown");
      forwarded = payload as Record<string, unknown>;
      return {
        siteId: site.id,
        dimension: "page",
        rows: 2,
        truncated: false,
        csv: "name,visitors,pageviews,events,bounce_rate,visit_duration_seconds\r\n/,5,8,8,20,45\r\n/docs,3,4,4,0,90\r\n",
      };
    }) as AnalyticsClient;

    const service = createSiteLifecycleService({ db, analytics });
    const start = Date.UTC(2026, 4, 1);
    const end = Date.UTC(2026, 4, 10);
    const res = await service.exportFullBreakdown("owner-1", site.id, {
      dimension: "page",
      start,
      end,
      filters: [{ dimension: "segment", operator: "is", values: [seg.id] }],
    });

    expect(forwarded?.limit).toBe(50_000);
    expect(forwarded?.filters).toEqual([
      { dimension: "source", operator: "is", values: ["Google"] },
    ]);
    expect(res.filename).toBe("docs.example.com-page.csv");
    expect(res.rows).toBe(2);
    expect(res.content.startsWith("\ufeffname,visitors")).toBe(true);
  });

  test("lifecycleModule guards all endpoints with session auth and serves retention/export/delete over HTTP", async () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com");
    const team = db.createTeam("owner-1", "Acme");
    const site = db.createSite("owner-1", team.id, "http.example.com", "UTC");
    db.setSiteVisibility("owner-1", site.id, true);

    const analytics = (async (path: string) => {
      if (path === "/lifecycle/prune-retention") {
        return { siteId: site.id, cutoff: 1000, deletedEvents: 2, deletedSessions: 1, deletedBots: 0 };
      }
      if (path === "/lifecycle/delete-site") {
        return { events: 7, sessions: 3, bots: 1 };
      }
      if (path === "/lifecycle/export-plausible") {
        return {
          siteId: site.id,
          timezone: "UTC",
          startDate: "2026-04-01",
          endDate: "2026-04-01",
          files: [{ filename: "imported_visitors_20260401_20260401.csv", dataset: "imported_visitors", startDate: "2026-04-01", endDate: "2026-04-01", rows: 0, csv: "date,visitors,visits,visit_duration,bounces,pageviews\r\n" }],
        };
      }
      if (path === "/lifecycle/export-events") {
        return { siteId: site.id, format: "ndjson", rows: 1, truncated: false, content: '{"id":"e1"}\n' };
      }
      if (path === "/lifecycle/export-breakdown") {
        return { siteId: site.id, dimension: "page", rows: 1, truncated: false, csv: "name,visitors,pageviews,events,bounce_rate,visit_duration_seconds\r\n/,1,1,1,0,10\r\n" };
      }
      throw new Error(`Unexpected path: ${path}`);
    }) as AnalyticsClient;

    const fakeAuth = {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get("x-test-user");
          return userId ? { user: { id: userId } } : null;
        },
      },
    };

    const app = new Elysia({ prefix: "/api" })
      .onError(({ error, set }) => {
        const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
        set.status = resolved instanceof HttpError ? resolved.status : 500;
        return { error: resolved instanceof HttpError ? resolved.message : "Internal error" };
      })
      .use(
        lifecycleModule({
          db,
          analytics,
          auth: fakeAuth,
        } as unknown as ServerServices),
      );

    // Anonymous requests must be rejected with 401 even on a public site
    for (const [method, path] of [
      ["GET", `/api/sites/${site.id}/retention`],
      ["PUT", `/api/sites/${site.id}/retention`],
      ["POST", `/api/sites/${site.id}/retention/run`],
      ["GET", `/api/sites/${site.id}/export/zip`],
      ["GET", `/api/sites/${site.id}/export/events`],
      ["POST", `/api/sites/${site.id}/export/breakdown`],
      ["DELETE", `/api/sites/${site.id}`],
    ] as const) {
      const res = await app.handle(new Request(`http://localhost${path}`, { method }));
      expect(res.status).toBe(401);
    }

    const authHeaders = { "x-test-user": "owner-1", "content-type": "application/json" };

    // PUT & GET retention
    const putRet = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}/retention`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ retentionDays: 90 }),
      }),
    );
    expect(putRet.status).toBe(200);
    expect(await putRet.json()).toMatchObject({ siteId: site.id, retentionDays: 90 });

    const runRet = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}/retention/run`, {
        method: "POST",
        headers: { "x-test-user": "owner-1" },
      }),
    );
    expect(runRet.status).toBe(200);
    expect(await runRet.json()).toMatchObject({ deletedEvents: 2, deletedSessions: 1 });

    // GET export zip
    const zipRes = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}/export/zip`, {
        headers: { "x-test-user": "owner-1" },
      }),
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("content-disposition")).toContain("attachment; filename=");
    expect(zipRes.headers.get("cache-control")).toBe("private, no-store");

    // GET export events ndjson
    const evRes = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}/export/events?format=ndjson`, {
        headers: { "x-test-user": "owner-1" },
      }),
    );
    expect(evRes.status).toBe(200);
    expect(evRes.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(evRes.headers.get("x-export-rows")).toBe("1");

    // POST export breakdown
    const brRes = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}/export/breakdown`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          dimension: "page",
          start: Date.UTC(2026, 3, 1),
          end: Date.UTC(2026, 3, 2),
        }),
      }),
    );
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");

    // DELETE site
    const delRes = await app.handle(
      new Request(`http://localhost/api/sites/${site.id}`, {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({ confirmDomain: "http.example.com" }),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      siteId: site.id,
      teamId: team.id,
      domain: "http.example.com",
      deletedEvents: 7,
      deletedSessions: 3,
      deletedBots: 1,
    });
  });
});
