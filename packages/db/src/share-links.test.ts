import { describe, expect, test } from "bun:test";
import { ControlDatabase, createSegment, deleteSegment } from "./index";
import {
  createShareLink,
  findOrCreateNamedShareLink,
  hashShareLinkPassword,
  listShareLinks,
  resolveShareLinkBySlug,
  resolveShareLinkLockState,
  resolveShareLinkSegment,
  revokeShareLink,
  shareLinksLockedFiltersMigration,
  shareLinksMigration,
  verifyShareLinkAccessPassword,
  verifyShareLinkPassword,
} from "./share-links";

function fixture() {
  const db = new ControlDatabase(":memory:");
  shareLinksMigration(db.sqlite);
  // Idempotent migration check
  shareLinksMigration(db.sqlite);
  db.sqlite
    .query(
      "INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)",
    )
    .run("owner", "Owner", "owner@example.invalid");
  const team = db.createTeam("owner", "Share Team");
  const siteA = db.createSite("owner", team.id, "alpha.test", "UTC");
  const siteB = db.createSite("owner", team.id, "beta.test", "UTC");
  return { db, team, siteA, siteB };
}

describe("packages/db share-links", () => {
  test("password hashing uses async scrypt with random salts and timingSafeEqual", async () => {
    const hash1 = await hashShareLinkPassword("hunter2-secret");
    const hash2 = await hashShareLinkPassword("hunter2-secret");
    expect(hash1).not.toBe(hash2);
    expect(hash1.startsWith("scrypt$")).toBe(true);
    expect(await verifyShareLinkPassword("hunter2-secret", hash1)).toBe(true);
    expect(await verifyShareLinkPassword("hunter2-secret", hash2)).toBe(true);
    expect(await verifyShareLinkPassword("wrong-password", hash1)).toBe(false);
    expect(await verifyShareLinkPassword("hunter2-secret", "invalid-format")).toBe(false);
  });

  test("creates, lists, resolves, preserves locked_filters across segment deletion, and revokes share links", async () => {
    const f = fixture();
    try {
      const now = 1_700_000_000_000;
      const seg = createSegment(f.db, "owner", f.siteA.id, {
        name: "Organic US",
        type: "site",
        filters: [{ dimension: "country", operator: "is", values: ["US"] }],
      });
      const personalSeg = createSegment(f.db, "owner", f.siteA.id, {
        name: "My filter",
        type: "personal",
        filters: [{ dimension: "page", operator: "is", values: ["/pricing"] }],
      });

      // Personal segment and cross-site segment are rejected
      await expect(
        createShareLink(
          f.db,
          f.siteA.id,
          "owner",
          { name: "Bad", segmentId: personalSeg.id },
          now,
        ),
      ).rejects.toThrow();
      await expect(
        createShareLink(
          f.db,
          f.siteB.id,
          "owner",
          { name: "Cross site", segmentId: seg.id },
          now,
        ),
      ).rejects.toThrow();

      const link = await createShareLink(
        f.db,
        f.siteA.id,
        "owner",
        {
          name: "Board deck",
          password: "board-password-2026",
          segmentId: seg.id,
          lockedPeriod: "28d",
          allowEmbed: true,
          expiresAt: now + 3_600_000,
        },
        now,
      );

      expect(link.hasPassword).toBe(true);
      expect(link.allowEmbed).toBe(true);
      expect(link.lockedPeriod).toBe("28d");
      expect(link.segmentId).toBe(seg.id);
      expect(link.slug).toMatch(/^[a-z0-9]{12}$/);
      expect((link as Record<string, unknown>).passwordHash).toBeUndefined();
      expect((link as Record<string, unknown>).password_hash).toBeUndefined();

      expect(listShareLinks(f.db, f.siteA.id)).toEqual([link]);
      expect(listShareLinks(f.db, f.siteB.id)).toEqual([]);

      // Active resolution and password check
      expect(resolveShareLinkBySlug(f.db, link.slug, now + 1000)).toEqual(link);
      expect(
        await verifyShareLinkAccessPassword(
          f.db,
          link.slug,
          "board-password-2026",
          now + 1000,
        ),
      ).toEqual(link);
      expect(
        await verifyShareLinkAccessPassword(
          f.db,
          link.slug,
          "wrong-password",
          now + 1000,
        ),
      ).toBeNull();

      // Locked segment resolution & immutable locked_filters snapshot after segment deletion
      const resolvedSeg = resolveShareLinkSegment(f.db, f.siteA.id, seg.id);
      expect(resolvedSeg).toEqual({
        id: seg.id,
        name: "Organic US",
        filters: [{ dimension: "country", operator: "is", values: ["US"] }],
      });
      deleteSegment(f.db, "owner", f.siteA.id, seg.id);
      expect(resolveShareLinkBySlug(f.db, link.slug, now + 1000)?.segmentId).toBeNull();
      const afterDelete = resolveShareLinkLockState(f.db, f.siteA.id, link.id);
      expect(afterDelete).toEqual({
        required: true,
        missing: false,
        segment: {
          id: `snapshot:${link.id}`,
          name: "Organic US",
          filters: [{ dimension: "country", operator: "is", values: ["US"] }],
        },
      });

      // Missing snapshot with requires_segment=1 fails CLOSED
      f.db.sqlite
        .query("UPDATE site_share_links SET locked_filters=NULL WHERE id=?")
        .run(link.id);
      expect(resolveShareLinkLockState(f.db, f.siteA.id, link.id)).toEqual({
        required: true,
        missing: true,
      });

      // Expiration
      expect(
        resolveShareLinkBySlug(f.db, link.slug, now + 3_600_000),
      ).toBeNull();
      expect(
        await verifyShareLinkAccessPassword(
          f.db,
          link.slug,
          "board-password-2026",
          now + 3_600_000,
        ),
      ).toBeNull();

      // Revocation isolates by site and prevents reuse
      expect(() => revokeShareLink(f.db, f.siteB.id, link.id, now + 1000)).toThrow();
      expect(revokeShareLink(f.db, f.siteA.id, link.id, now + 1000)).toEqual({
        revoked: true,
      });
      expect(resolveShareLinkBySlug(f.db, link.slug, now + 1000)).toBeNull();
      expect(listShareLinks(f.db, f.siteA.id)).toEqual([]);
      expect(
        listShareLinks(f.db, f.siteA.id, { includeRevoked: true })[0]?.revokedAt,
      ).toBe(now + 1000);
      expect(() => revokeShareLink(f.db, f.siteA.id, link.id, now + 2000)).toThrow();
    } finally {
      f.db.close();
    }
  });

  test("shareLinksLockedFiltersMigration backfills existing segment_id links idempotently", async () => {
    const f = fixture();
    try {
      const seg = createSegment(f.db, "owner", f.siteA.id, {
        name: "Docs",
        type: "site",
        filters: [{ dimension: "page", operator: "contains", values: ["/docs"] }],
      });
      f.db.sqlite
        .query(
          `INSERT INTO site_share_links (id, site_id, name, slug, segment_id, allow_embed, created_at, locked_filters, locked_segment_name, requires_segment)
           VALUES ('legacy-1', ?, 'Legacy', 'legacyslug01', ?, 0, 1000, NULL, NULL, 0)`,
        )
        .run(f.siteA.id, seg.id);
      shareLinksLockedFiltersMigration(f.db.sqlite);
      shareLinksLockedFiltersMigration(f.db.sqlite);
      deleteSegment(f.db, "owner", f.siteA.id, seg.id);
      const state = resolveShareLinkLockState(f.db, f.siteA.id, "legacy-1");
      expect(state).toMatchObject({
        required: true,
        missing: false,
        segment: {
          name: "Docs",
          filters: [{ dimension: "page", operator: "contains", values: ["/docs"] }],
        },
      });
    } finally {
      f.db.close();
    }
  });

  test("findOrCreateNamedShareLink is idempotent per site and name", () => {
    const f = fixture();
    try {
      const now = 1_700_000_000_000;
      const first = findOrCreateNamedShareLink(f.db, f.siteA.id, "owner", "Partner", now);
      const second = findOrCreateNamedShareLink(f.db, f.siteA.id, "owner", "  Partner  ", now + 1000);
      const otherName = findOrCreateNamedShareLink(f.db, f.siteA.id, "owner", "Press", now + 2000);
      const otherSite = findOrCreateNamedShareLink(f.db, f.siteB.id, "owner", "Partner", now + 2000);

      expect(second).toEqual(first);
      expect(otherName.slug).not.toBe(first.slug);
      expect(otherSite.slug).not.toBe(first.slug);

      // Revoking creates a fresh link next time
      revokeShareLink(f.db, f.siteA.id, first.id, now + 3000);
      const recreated = findOrCreateNamedShareLink(f.db, f.siteA.id, "owner", "Partner", now + 4000);
      expect(recreated.id).not.toBe(first.id);
      expect(recreated.slug).not.toBe(first.slug);
    } finally {
      f.db.close();
    }
  });
});
