import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase, createSegment, deleteSegment, resolveShareLinkBySlug } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { lockedPeriodRange } from "../../../../packages/shared/src/share-links";
import { shareLinksMigration } from "../../../../packages/db/src/share-links";
import { securityHeaders } from "../middleware/security-headers";
import { shareLinksModule } from "../module/share-links";
import { assetsModule } from "../module/assets";
import type { ServerServices } from "./index";
import { ShareLinkService, ShareUnlockRateLimit } from "./share-links";

function fixture(appUrl = "https://analytics.example.test") {
  const db = new ControlDatabase(":memory:");
  shareLinksMigration(db.sqlite);
  for (const id of ["owner", "admin", "editor", "viewer", "outsider"]) {
    db.sqlite
      .query(
        "INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)",
      )
      .run(id, id, `${id}@example.invalid`);
  }
  const team = db.createTeam("owner", "Team A");
  for (const role of ["admin", "editor", "viewer"] as const) {
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, role, role);
  }
  const site = db.createSite("owner", team.id, "private.example.test", "UTC");
  const analyticsCalls: { path: string; payload: Record<string, unknown> }[] = [];
  const analytics = async (path: string, payload: unknown) => {
    analyticsCalls.push({ path, payload: payload as Record<string, unknown> });
    if (path === "/overview-card") {
      return {
        visitors: 42,
        pageviews: 100,
        events: 100,
        visits: 50,
        bounceRate: 40,
        visitDuration: 60,
        series: [],
        firstEvent: null,
        watermark: 1000,
        rawOnly: true,
      };
    }
    return { rows: [], totalVisitors: 0, hasMore: false, dimension: "source" };
  };
  const service = new ShareLinkService({
    db,
    analytics,
    authSecret: "share-links-service-test-secret-at-least-32-chars",
    appUrl,
    trustProxy: true,
    rateLimit: new ShareUnlockRateLimit(
      "share-links-service-test-secret-at-least-32-chars",
      3,
      60_000,
    ),
  });
  return { db, team, site, service, analyticsCalls };
}

describe("ShareLinkService", () => {
  test("restricts management endpoints to team owner and admin", async () => {
    const f = fixture();
    try {
      const created = await f.service.create("admin", f.site.id, {
        name: "Admin link",
        allowEmbed: true,
      });
      expect(f.service.list("owner", f.site.id)).toEqual([created]);
      for (const userId of ["editor", "viewer", "outsider"]) {
        expect(() => f.service.list(userId, f.site.id)).toThrow();
        expect(() =>
          f.service.create(userId, f.site.id, { name: "Blocked" }),
        ).toThrow();
        expect(() =>
          f.service.revoke(userId, f.site.id, created.id),
        ).toThrow();
      }
      expect(f.service.revoke("owner", f.site.id, created.id)).toEqual({
        revoked: true,
      });
    } finally {
      f.db.close();
    }
  });

  test("password-protected link never leaks site metadata or segment filters, sets narrow cookie Path, and enforces lockedPeriod server-side", async () => {
    const f = fixture("https://analytics.example.test");
    try {
      const seg = createSegment(f.db, "owner", f.site.id, {
        name: "Docs only",
        type: "site",
        filters: [{ dimension: "page", operator: "contains", values: ["/secret-docs"] }],
      });
      const link = await f.service.create("owner", f.site.id, {
        name: "Confidential Board View",
        password: "super-secret-password",
        segmentId: seg.id,
        lockedPeriod: "28d",
        allowEmbed: true,
      });

      const unauthReq = new Request("https://analytics.example.test/api/share-links/" + link.slug, {
        headers: { "x-forwarded-for": "198.51.100.10" },
      });

      // Before unlock: site, lockedSegment, lockedPeriod MUST be null!
      const locked = f.service.getAccess(link.slug, unauthReq);
      expect(locked).toEqual({
        slug: link.slug,
        name: "Confidential Board View",
        requiresPassword: true,
        unlocked: false,
        allowEmbed: true,
        lockedPeriod: null,
        lockedSegment: null,
        site: null,
      });

      // Report endpoint rejects without cookie
      expect(() =>
        f.service.overviewCard(link.slug, unauthReq, { start: 0, end: 86_400_000 }),
      ).toThrow("Password required");

      // Wrong password fails
      await expect(
        f.service.unlock(link.slug, unauthReq, { password: "wrong-password" }),
      ).rejects.toThrow("Incorrect password");

      // Correct password returns signed HttpOnly SameSite=None; Secure cookie scoped to /api/share-links/:slug
      const unlockedRes = await f.service.unlock(link.slug, unauthReq, {
        password: "super-secret-password",
      });
      expect(unlockedRes.unlocked).toBe(true);
      expect(unlockedRes.setCookie).toContain(`evumi-share-${link.slug}=`);
      expect(unlockedRes.setCookie).toContain(`Path=/api/share-links/${link.slug};`);
      expect(unlockedRes.setCookie).toContain("HttpOnly");
      expect(unlockedRes.setCookie).toContain("SameSite=None");
      expect(unlockedRes.setCookie).toContain("Secure");

      const cookiePair = unlockedRes.setCookie!.split(";")[0]!;
      const authedReq = new Request("https://analytics.example.test/api/share-links/" + link.slug, {
        headers: { cookie: cookiePair },
      });

      // Tampered cookie is rejected
      const tamperedReq = new Request("https://analytics.example.test/api/share-links/" + link.slug, {
        headers: { cookie: cookiePair + "x" },
      });
      expect(f.service.getAccess(link.slug, tamperedReq).unlocked).toBe(false);

      // Valid cookie unlocks site projection and locked segment badge WITHOUT raw filters!
      const access = f.service.getAccess(link.slug, authedReq);
      expect(access.unlocked).toBe(true);
      expect(access.lockedPeriod).toBe("28d");
      expect(access.lockedSegment).toEqual({ id: seg.id, name: "Docs only" });
      expect((access.lockedSegment as Record<string, unknown>).filters).toBeUndefined();
      expect(JSON.stringify(access)).not.toContain("/secret-docs");
      expect(access.site?.domain).toBe("private.example.test");
      expect(access.site?.teamId).toBe("public");
      expect(access.site?.publicAccess).toBe(true);

      // Report call enforces BOTH locked segment filters AND authoritative lockedPeriod window server-side!
      const fixedNow = Date.UTC(2026, 4, 15, 14, 30, 0);
      const expectedRange = lockedPeriodRange("28d", "UTC", fixedNow);
      await f.service.overviewCard(
        link.slug,
        authedReq,
        {
          start: 1000,
          end: 86_401_000,
          interval: "minute",
          filters: [{ dimension: "country", operator: "is", values: ["US"] }],
        },
        undefined,
        fixedNow,
      );
      expect(f.analyticsCalls).toHaveLength(1);
      expect(f.analyticsCalls[0]?.payload.start).toBe(expectedRange.start);
      expect(f.analyticsCalls[0]?.payload.end).toBe(expectedRange.end);
      expect(f.analyticsCalls[0]?.payload.interval).toBe("day");
      expect(f.analyticsCalls[0]?.payload.filters).toEqual([
        { dimension: "page", operator: "contains", values: ["/secret-docs"] },
        { dimension: "country", operator: "is", values: ["US"] },
      ]);

      // Deleting the underlying segment still enforces immutable locked_filters snapshot!
      deleteSegment(f.db, "owner", f.site.id, seg.id);
      await f.service.breakdown(
        link.slug,
        authedReq,
        "source",
        { start: 0, end: 1000 },
        undefined,
        fixedNow,
      );
      expect(f.analyticsCalls).toHaveLength(2);
      expect(f.analyticsCalls[1]?.payload.start).toBe(expectedRange.start);
      expect(f.analyticsCalls[1]?.payload.end).toBe(expectedRange.end);
      expect(f.analyticsCalls[1]?.payload.filters).toEqual([
        { dimension: "page", operator: "contains", values: ["/secret-docs"] },
      ]);

      // If locked_filters snapshot is absent on a required-segment link, FAIL CLOSED with 410!
      f.db.sqlite
        .query("UPDATE site_share_links SET locked_filters=NULL WHERE id=?")
        .run(link.id);
      expect(() => f.service.getAccess(link.slug, authedReq)).toThrow(
        "Locked segment no longer exists",
      );
      let err: unknown;
      try {
        await f.service.overviewCard(link.slug, authedReq, { start: 1000, end: 86_401_000 }, undefined, fixedNow);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(410);
    } finally {
      f.db.close();
    }
  });

  test("unlock rate limit throttles brute force, uses LRU eviction (no global wipe), and isolates 404 probes per IP", async () => {
    const f = fixture();
    try {
      const link = await f.service.create("owner", f.site.id, {
        name: "Locked",
        password: "correct-password",
      });
      const reqIp1 = new Request("https://analytics.example.test/api/share-links/" + link.slug + "/unlock", {
        headers: { "x-forwarded-for": "203.0.113.5" },
      });
      const reqIp2 = new Request("https://analytics.example.test/api/share-links/" + link.slug + "/unlock", {
        headers: { "x-forwarded-for": "203.0.113.6" },
      });

      for (let i = 0; i < 3; i++) {
        await expect(
          f.service.unlock(link.slug, reqIp1, { password: "bad-password" }),
        ).rejects.toThrow("Incorrect password");
      }
      // 4th attempt from same IP gets 429 even with correct password
      await expect(
        f.service.unlock(link.slug, reqIp1, { password: "correct-password" }),
      ).rejects.toMatchObject({ status: 429 });

      // Different IP can still unlock
      expect(
        (await f.service.unlock(link.slug, reqIp2, { password: "correct-password" })).unlocked,
      ).toBe(true);

      // 404 probing random nonexistent slugs uses a separate per-IP bucket and gets throttled
      const reqProbe = new Request("https://analytics.example.test/api/share-links/missing/unlock", {
        headers: { "x-forwarded-for": "203.0.113.99" },
      });
      for (let i = 0; i < 3; i++) {
        await expect(
          f.service.unlock(`nonexistent-${i}`, reqProbe, { password: "guess-password" }),
        ).rejects.toMatchObject({ status: 404 });
      }
      await expect(
        f.service.unlock("nonexistent-999", reqProbe, { password: "guess-password" }),
      ).rejects.toMatchObject({ status: 429 });

      // LRU eviction at capacity never wipes all other active buckets!
      const smallRl = new ShareUnlockRateLimit("secret", 2, 60_000, 3);
      const t0 = 10_000;
      smallRl.recordFailure("1.1.1.1", "s1", t0);
      smallRl.recordFailure("1.1.1.1", "s1", t0 + 1); // locked (oldest)
      smallRl.recordFailure("2.2.2.2", "s2", t0 + 2);
      smallRl.recordFailure("2.2.2.2", "s2", t0 + 3); // locked (kept)
      smallRl.recordFailure("3.3.3.3", "s3", t0 + 4);
      smallRl.recordFailure("3.3.3.3", "s3", t0 + 5); // locked (kept)
      // 4th distinct bucket evicts ONLY the oldest (s1), keeping s2 and s3 locked!
      smallRl.recordFailure("4.4.4.4", "s4", t0 + 6);
      expect(smallRl.check("1.1.1.1", "s1", t0 + 7)).toBeNull();
      expect(smallRl.check("2.2.2.2", "s2", t0 + 7)).not.toBeNull();
      expect(smallRl.check("3.3.3.3", "s3", t0 + 7)).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("shareLinksModule sets Cache-Control only on /share-links/* without leaking to sibling routes", async () => {
    const f = fixture();
    try {
      const link = await f.service.create("owner", f.site.id, { name: "Scoped cache" });
      const app = new Elysia({ aot: false })
        .use(assetsModule())
        .use(
          new Elysia({ prefix: "/api", aot: false }).use(
            shareLinksModule({
              db: f.db,
              auth: { api: { getSession: async () => null } },
              analytics: async () => ({}),
              config: {
                authSecret: "share-links-service-test-secret-at-least-32-chars",
                appUrl: "https://analytics.example.test",
                trustProxy: false,
              },
              getPeer: () => "127.0.0.1",
            } as unknown as ServerServices),
          ),
        );

      const shareRes = await app.handle(
        new Request(`https://analytics.example.test/api/share-links/${link.slug}`),
      );
      expect(shareRes.status).toBe(200);
      expect(shareRes.headers.get("cache-control")).toBe("private, no-store");

      // Sibling static asset route MUST keep its own Cache-Control header!
      const assetRes = await app.handle(
        new Request("https://analytics.example.test/js/LICENSE"),
      );
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toBe("public, max-age=3600");
    } finally {
      f.db.close();
    }
  });
});

describe("securityHeaders embed iframe policy", () => {
  test("allows iframe embedding ONLY for active named share links with allowEmbed === true", async () => {
    const f = fixture();
    try {
      const embeddable = await f.service.create("owner", f.site.id, {
        name: "Embeddable",
        allowEmbed: true,
      });
      const nonEmbeddable = await f.service.create("owner", f.site.id, {
        name: "No embed",
        allowEmbed: false,
      });
      const revoked = await f.service.create("owner", f.site.id, {
        name: "Revoked embed",
        allowEmbed: true,
      });
      f.service.revoke("owner", f.site.id, revoked.id);

      const app = new Elysia({ aot: false })
        .use(
          securityHeaders("https://analytics.example.test", {
            canEmbedShareSlug: (slug) =>
              Boolean(resolveShareLinkBySlug(f.db, slug)?.allowEmbed),
          }),
        )
        .get("/*", () => "ok");

      const embedded = await app.handle(
        new Request(`https://analytics.example.test/share/${embeddable.slug}?embed=true&theme=dark`),
      );
      expect(embedded.headers.get("x-frame-options")).toBeNull();
      expect(embedded.headers.get("content-security-policy")).toBe("frame-ancestors *");
      expect(embedded.headers.get("x-content-type-options")).toBe("nosniff");
      expect(embedded.headers.get("strict-transport-security")).toContain("max-age=");

      for (const url of [
        `https://analytics.example.test/share/${embeddable.slug}`,
        `https://analytics.example.test/share/${embeddable.slug}?embed=false`,
        `https://analytics.example.test/share/${embeddable.slug}/extra?embed=true`,
        `https://analytics.example.test/share/${nonEmbeddable.slug}?embed=true`,
        `https://analytics.example.test/share/${revoked.slug}?embed=true`,
        "https://analytics.example.test/share/unknownslug99?embed=true",
        "https://analytics.example.test/sites?embed=true",
        `https://analytics.example.test/api/share-links/${embeddable.slug}?embed=true`,
      ]) {
        const res = await app.handle(new Request(url));
        expect(res.headers.get("x-frame-options"), url).toBe("SAMEORIGIN");
        expect(res.headers.get("content-security-policy"), url).toBe("frame-ancestors 'self'");
      }
    } finally {
      f.db.close();
    }
  });
});
