import { describe, expect, test } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import type { OverviewCard, SiteSummary } from "@evumi/shared";
import { RollupService } from "./rollup";

function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "guest", "outsider"]) {
    db.sqlite
      .query(
        "INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)",
      )
      .run(id, id, `${id}@example.invalid`);
  }
  const team = db.createTeam("owner", "Rollup Team");
  const otherTeam = db.createTeam("outsider", "Other Team");
  db.sqlite
    .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
    .run(team.id, "guest", "guest");

  const sites = Array.from({ length: 6 }, (_, i) =>
    db.createSite("owner", team.id, `site-${i}.test`, "UTC"),
  );
  const otherSite = db.createSite("outsider", otherTeam.id, "other.test", "UTC");
  // Guest only has access to site-0
  db.sqlite
    .query("INSERT INTO site_grants(site_id,user_id,role) VALUES (?,?,?)")
    .run(sites[0]!.id, "guest", "viewer");

  return { db, team, otherTeam, sites, otherSite };
}

describe("RollupService.batchSummaries", () => {
  test("queries authorized sites in one batched /summaries call and excludes unauthorized sites", async () => {
    const f = fixture();
    try {
      let calls = 0;
      const queried: string[] = [];
      const service = new RollupService(f.db, async (path, payload) => {
        expect(path).toBe("/summaries");
        calls++;
        const { teamId, siteIds } = payload as { teamId: string; siteIds: string[] };
        expect(teamId).toBe(f.team.id);
        queried.push(...siteIds);
        const out: Record<string, SiteSummary> = {};
        for (const id of siteIds) {
          out[id] = {
            visitors: 10,
            previousVisitors: 5,
            currentVisitors: 1,
            hours: [{ hour: "2026-12-07T00:00", visitors: 10 }],
          };
        }
        return out;
      });

      const res = await service.batchSummaries("owner", f.team.id, {
        siteIds: [...f.sites.map((s) => s.id), f.otherSite.id],
      });
      expect(calls).toBe(1);
      expect(queried).toHaveLength(6);
      expect(queried).not.toContain(f.otherSite.id);
      expect(res.summaries[f.sites[0]!.id]?.visitors).toBe(10);
      expect(res.summaries[f.otherSite.id]).toBeNull();

      // Guest only receives summaries for granted sites
      queried.length = 0;
      const guestRes = await service.batchSummaries("guest", f.team.id, {
        siteIds: [f.sites[0]!.id, f.sites[1]!.id],
      });
      expect(queried).toEqual([f.sites[0]!.id]);
      expect(guestRes.summaries[f.sites[0]!.id]?.visitors).toBe(10);
      expect(guestRes.summaries[f.sites[1]!.id]).toBeNull();

      // Outsider is rejected
      await expect(
        service.batchSummaries("outsider", f.team.id, {
          siteIds: [f.sites[0]!.id],
        }),
      ).rejects.toThrow();

      // More than 50 siteIds is rejected
      await expect(
        service.batchSummaries("owner", f.team.id, {
          siteIds: Array.from({ length: 51 }, (_, i) => `id-${i}`),
        }),
      ).rejects.toThrow();
    } finally {
      f.db.close();
    }
  });
});

describe("RollupService.teamRollup", () => {
  test("aggregates totals with weighted bounceRate/visitDuration, aligned series, sorted sites, and visitorsDeduplicated=false", async () => {
    const f = fixture();
    try {
      const cards = new Map<string, OverviewCard>([
        [
          f.sites[0]!.id,
          {
            visitors: 100,
            visits: 200,
            pageviews: 500,
            events: 550,
            bounceRate: 20, // 20% of 200 visits = 40 bounced
            visitDuration: 120, // 120s * 200 visits = 24,000s
            rawOnly: true,
            firstEvent: Date.UTC(2026, 10, 15),
            watermark: null,
            series: [
              {
                date: "2026-12-01",
                visitors: 60,
                visits: 100,
                pageviews: 300,
                viewsPerVisit: 3,
                bounceRate: 10,
                visitDuration: 100,
              },
              {
                date: "2026-12-02",
                visitors: 40,
                visits: 100,
                pageviews: 200,
                viewsPerVisit: 2,
                bounceRate: 30,
                visitDuration: 140,
              },
            ],
          },
        ],
        [
          f.sites[1]!.id,
          {
            visitors: 250,
            visits: 50,
            pageviews: 125,
            events: 150,
            bounceRate: 70, // 70% of 50 visits = 35 bounced
            visitDuration: 20, // 20s * 50 visits = 1,000s
            rawOnly: true,
            firstEvent: Date.UTC(2026, 9, 1),
            watermark: null,
            series: [
              {
                date: "2026-12-01",
                visitors: 250,
                visits: 50,
                pageviews: 125,
                viewsPerVisit: 2.5,
                bounceRate: 70,
                visitDuration: 20,
              },
            ],
          },
        ],
      ]);

      let rollupCalls = 0;
      const service = new RollupService(f.db, async (path, payload) => {
        expect(path).toBe("/team-rollup");
        rollupCalls++;
        const { siteIds } = payload as { siteIds: string[] };
        const out: Record<string, OverviewCard> = {};
        for (const id of siteIds) out[id] = cards.get(id)!;
        return out;
      });

      const result = await service.teamRollup("owner", f.team.id, {
        start: Date.UTC(2026, 11, 1),
        end: Date.UTC(2026, 11, 3),
        interval: "day",
        siteIds: [f.sites[0]!.id, f.sites[1]!.id],
      });
      expect(rollupCalls).toBe(1);

      expect(result.visitorsDeduplicated).toBe(false);
      expect(result.summedVisitors).toBe(350);
      expect(result.visits).toBe(250);
      expect(result.pageviews).toBe(625);
      expect(result.events).toBe(700);
      expect(result.viewsPerVisit).toBeCloseTo(2.5, 5);
      // Weighted bounceRate: (20*200 + 70*50) / 250 = 7500 / 250 = 30
      expect(result.bounceRate).toBeCloseTo(30, 5);
      // Weighted visitDuration: (120*200 + 20*50) / 250 = 25000 / 250 = 100
      expect(result.visitDuration).toBeCloseTo(100, 5);
      // Earliest non-null firstEvent across all queried sites
      expect(result.firstEvent).toBe(Date.UTC(2026, 9, 1));

      // Sites sorted by visitors descending (site-1 has 250 > site-0's 100)
      expect(result.sites.map((s) => s.domain)).toEqual([
        "site-1.test",
        "site-0.test",
      ]);

      // Aligned time series
      expect(result.series).toHaveLength(2);
      expect(result.series[0]).toMatchObject({
        date: "2026-12-01",
        visitors: 310,
        visits: 150,
        pageviews: 425,
      });
      // Day 1 weighted bounceRate: (10*100 + 70*50) / 150 = 4500 / 150 = 30
      expect(result.series[0]!.bounceRate).toBeCloseTo(30, 5);
      // Day 1 weighted visitDuration: (100*100 + 20*50) / 150 = 11000 / 150 = 73.333...
      expect(result.series[0]!.visitDuration).toBeCloseTo(11000 / 150, 5);

      expect(result.series[1]).toMatchObject({
        date: "2026-12-02",
        visitors: 40,
        visits: 100,
        pageviews: 200,
        bounceRate: 30,
        visitDuration: 140,
      });
    } finally {
      f.db.close();
    }
  });

  test("rejects unauthorized siteIds and enforces guest grants", async () => {
    const f = fixture();
    try {
      const service = new RollupService(f.db, async (path, payload) => {
        expect(path).toBe("/team-rollup");
        const { siteIds } = payload as { siteIds: string[] };
        const out: Record<string, OverviewCard> = {};
        for (const id of siteIds) {
          out[id] = {
            visitors: 1,
            visits: 1,
            pageviews: 1,
            events: 1,
            bounceRate: 0,
            visitDuration: 10,
            rawOnly: true,
            firstEvent: null,
            watermark: null,
            series: [],
          };
        }
        return out;
      });

      // Guest requesting ungranted site is rejected with 404
      await expect(
        service.teamRollup("guest", f.team.id, {
          start: Date.UTC(2026, 11, 1),
          end: Date.UTC(2026, 11, 2),
          siteIds: [f.sites[1]!.id],
        }),
      ).rejects.toThrow("Site not found");

      // Guest with omitted siteIds only aggregates granted sites
      const guestRollup = await service.teamRollup("guest", f.team.id, {
        start: Date.UTC(2026, 11, 1),
        end: Date.UTC(2026, 11, 2),
      });
      expect(guestRollup.siteCount).toBe(1);
      expect(guestRollup.sites[0]?.siteId).toBe(f.sites[0]!.id);
      expect(guestRollup.firstEvent).toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("preserves partial results for healthy sites when another site fails and throws 502 on total failure", async () => {
    const f = fixture();
    try {
      const partialService = new RollupService(f.db, async (path) => {
        expect(path).toBe("/team-rollup");
        return {
          cards: {
            [f.sites[0]!.id]: {
              visitors: 42,
              visits: 50,
              pageviews: 100,
              events: 110,
              bounceRate: 25,
              visitDuration: 60,
              rawOnly: true,
              firstEvent: Date.UTC(2026, 10, 1),
              watermark: Date.UTC(2026, 11, 2),
              series: [
                {
                  date: "2026-12-01",
                  visitors: 42,
                  visits: 50,
                  pageviews: 100,
                  viewsPerVisit: 2,
                  bounceRate: 25,
                  visitDuration: 60,
                },
              ],
            },
            [f.sites[1]!.id]: null,
          },
          errors: {
            [f.sites[1]!.id]: "Imported partition unreadable",
          },
        };
      });

      const res = await partialService.teamRollup("owner", f.team.id, {
        start: Date.UTC(2026, 11, 1),
        end: Date.UTC(2026, 11, 2),
        interval: "day",
        siteIds: [f.sites[0]!.id, f.sites[1]!.id],
      });
      expect(res.partial).toBe(true);
      expect(res.summedVisitors).toBe(42);
      expect(res.pageviews).toBe(100);
      expect(res.sites.find((s) => s.siteId === f.sites[0]!.id)?.visitors).toBe(42);
      expect(res.sites.find((s) => s.siteId === f.sites[1]!.id)?.error).toBe(
        "Imported partition unreadable",
      );

      // Total failure from backend surfaces as 502
      const failingService = new RollupService(f.db, async () => {
        throw new Error("Analytics service is unavailable");
      });
      await expect(
        failingService.teamRollup("owner", f.team.id, {
          start: Date.UTC(2026, 11, 1),
          end: Date.UTC(2026, 11, 2),
          interval: "day",
          siteIds: [f.sites[0]!.id],
        }),
      ).rejects.toMatchObject({ status: 502 });
    } finally {
      f.db.close();
    }
  });
});
