import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import { customAlphabet } from "nanoid";
import { HttpError, validFilters, type ReportFilter } from "@evumi/shared";
import {
  shareLinkLimit,
  validCreateShareLinkInput,
  validShareLinkName,
  type CreateShareLinkInput,
  type ShareLink,
} from "../../shared/src/share-links";
import type { ControlDatabase } from "./index";

const generateShareSlug = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 12);

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const SCRYPT_KEYLEN = 64;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export type ResolvedShareLinkSegment = {
  id: string;
  name: string;
  filters: ReportFilter[];
};

export type ShareLinkLockState =
  | { required: false }
  | { required: true; missing: true }
  | { required: true; missing: false; segment: ResolvedShareLinkSegment };

/**
 * Additive migration adding immutable locked segment snapshots (`locked_filters`,
 * `locked_segment_name`, `requires_segment`) so deleting a locked segment can never
 * escalate a restricted share link to unfiltered full-site analytics. Idempotent.
 */
export function shareLinksLockedFiltersMigration(db: Database): void {
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(site_share_links)")
      .all()
      .map((c) => c.name),
  );
  if (!columns.size) return;
  if (!columns.has("locked_filters")) {
    db.exec("ALTER TABLE site_share_links ADD COLUMN locked_filters TEXT");
  }
  if (!columns.has("locked_segment_name")) {
    db.exec("ALTER TABLE site_share_links ADD COLUMN locked_segment_name TEXT");
  }
  if (!columns.has("requires_segment")) {
    db.exec(
      "ALTER TABLE site_share_links ADD COLUMN requires_segment INTEGER NOT NULL DEFAULT 0 CHECK(requires_segment IN (0,1))",
    );
  }
  db.exec(`
    UPDATE site_share_links
    SET requires_segment = 1,
        locked_filters = COALESCE(
          locked_filters,
          (SELECT s.filters FROM segments s WHERE s.id = site_share_links.segment_id AND s.site_id = site_share_links.site_id)
        ),
        locked_segment_name = COALESCE(
          locked_segment_name,
          (SELECT s.name FROM segments s WHERE s.id = site_share_links.segment_id AND s.site_id = site_share_links.site_id)
        )
    WHERE segment_id IS NOT NULL
  `);
}

/**
 * Named share links with optional password protection, locked site segment, locked period,
 * iframe embedding permission, expiration, and soft revocation. Idempotent for replay tests.
 */
export function shareLinksMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_share_links (
      id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      segment_id TEXT REFERENCES segments(id) ON DELETE SET NULL,
      locked_period TEXT,
      allow_embed INTEGER NOT NULL DEFAULT 0 CHECK(allow_embed IN (0,1)),
      expires_at INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      created_by TEXT REFERENCES user(id) ON DELETE SET NULL,
      locked_filters TEXT,
      locked_segment_name TEXT,
      requires_segment INTEGER NOT NULL DEFAULT 0 CHECK(requires_segment IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS site_share_links_site ON site_share_links(site_id, created_at);
  `);
  shareLinksLockedFiltersMigration(db);
}

export async function hashShareLinkPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyShareLinkPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (typeof password !== "string" || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex || !/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{128}$/.test(hashHex))
    return false;
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = await scryptAsync(password, salt);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

type ShareLinkRow = {
  id: string;
  siteId: string;
  name: string;
  slug: string;
  hasPassword: number;
  segmentId: string | null;
  lockedPeriod: string | null;
  allowEmbed: number;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
};

type ShareLinkWithHashRow = ShareLinkRow & {
  passwordHash: string | null;
};

const selectPublic = `
  SELECT
    id,
    site_id siteId,
    name,
    slug,
    CASE WHEN password_hash IS NOT NULL THEN 1 ELSE 0 END hasPassword,
    segment_id segmentId,
    locked_period lockedPeriod,
    allow_embed allowEmbed,
    expires_at expiresAt,
    revoked_at revokedAt,
    created_at createdAt
  FROM site_share_links
`;

function projectRow(row: ShareLinkRow): ShareLink {
  return {
    id: row.id,
    siteId: row.siteId,
    name: row.name,
    slug: row.slug,
    hasPassword: Boolean(row.hasPassword),
    segmentId: row.segmentId,
    lockedPeriod: row.lockedPeriod,
    allowEmbed: Boolean(row.allowEmbed),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

function uniqueShareLinkSlug(db: Database, next = generateShareSlug): string {
  const check = db.query(
    `SELECT 1 FROM site_share_links WHERE slug=?
     UNION ALL SELECT 1 FROM sites WHERE public_slug=?
     UNION ALL SELECT 1 FROM site_share_aliases WHERE slug=?
     LIMIT 1`,
  );
  for (let attempt = 0; attempt < 100; attempt++) {
    const slug = next();
    if (!check.get(slug, slug, slug)) return slug;
  }
  throw new Error("Could not allocate a unique share link slug");
}

function verifyLockedSegment(
  db: ControlDatabase,
  siteId: string,
  segmentId: string,
): ResolvedShareLinkSegment {
  const seg = db.sqlite
    .query<{ id: string; name: string; type: string; filters: string }, [string, string]>(
      "SELECT id, name, type, filters FROM segments WHERE id=? AND site_id=?",
    )
    .get(segmentId, siteId);
  if (!seg) throw new HttpError(404, "Segment not found for this site");
  if (seg.type !== "site")
    throw new HttpError(400, "Share links can only lock a site segment");
  return {
    id: seg.id,
    name: seg.name,
    filters: validFilters(JSON.parse(seg.filters)),
  };
}

function insertShareLinkTx(
  db: ControlDatabase,
  siteId: string,
  createdBy: string | null,
  input: CreateShareLinkInput,
  passwordHash: string | null,
  now: number,
): ShareLink {
  const { n } = db.sqlite
    .query<{ n: number }, [string]>(
      "SELECT count(*) n FROM site_share_links WHERE site_id=? AND revoked_at IS NULL",
    )
    .get(siteId)!;
  if (n >= shareLinkLimit)
    throw new HttpError(
      409,
      `At most ${shareLinkLimit} active share links are supported per site`,
    );
  const lockedSeg = input.segmentId
    ? verifyLockedSegment(db, siteId, input.segmentId)
    : null;
  const id = crypto.randomUUID();
  const slug = uniqueShareLinkSlug(db.sqlite);
  db.sqlite
    .query(
      `INSERT INTO site_share_links
       (id, site_id, name, slug, password_hash, segment_id, locked_period, allow_embed, expires_at, revoked_at, created_at, created_by, locked_filters, locked_segment_name, requires_segment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      siteId,
      input.name,
      slug,
      passwordHash,
      lockedSeg?.id ?? null,
      input.lockedPeriod ?? null,
      input.allowEmbed ? 1 : 0,
      input.expiresAt ?? null,
      now,
      createdBy,
      lockedSeg ? JSON.stringify(lockedSeg.filters) : null,
      lockedSeg ? lockedSeg.name : null,
      lockedSeg ? 1 : 0,
    );
  const row = db.sqlite
    .query<ShareLinkRow, [string]>(`${selectPublic} WHERE id=?`)
    .get(id)!;
  return projectRow(row);
}

export function listShareLinks(
  db: ControlDatabase,
  siteId: string,
  options?: { includeRevoked?: boolean },
): ShareLink[] {
  const where = options?.includeRevoked
    ? "WHERE site_id=?"
    : "WHERE site_id=? AND revoked_at IS NULL";
  return db.sqlite
    .query<ShareLinkRow, [string]>(
      `${selectPublic} ${where} ORDER BY created_at DESC, id DESC`,
    )
    .all(siteId)
    .map(projectRow);
}

export async function createShareLink(
  db: ControlDatabase,
  siteId: string,
  createdBy: string | null,
  rawInput: unknown,
  now = Date.now(),
): Promise<ShareLink> {
  const input = validCreateShareLinkInput(rawInput, now);
  const passwordHash = input.password
    ? await hashShareLinkPassword(input.password)
    : null;
  return db.sqlite.transaction(() =>
    insertShareLinkTx(db, siteId, createdBy, input, passwordHash, now),
  )();
}

/**
 * Idempotent named share link lookup/creation for the Plausible-compatible
 * `PUT /v1/sites/shared-links` endpoint.
 */
export function findOrCreateNamedShareLink(
  db: ControlDatabase,
  siteId: string,
  createdBy: string | null,
  nameRaw: unknown,
  now = Date.now(),
): ShareLink {
  const name = validShareLinkName(nameRaw);
  return db.sqlite.transaction(() => {
    const existing = db.sqlite
      .query<ShareLinkRow, [string, string, number]>(
        `${selectPublic}
         WHERE site_id=? AND name=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
      )
      .get(siteId, name, now);
    if (existing) return projectRow(existing);
    return insertShareLinkTx(
      db,
      siteId,
      createdBy,
      { name, allowEmbed: false },
      null,
      now,
    );
  })();
}

export function revokeShareLink(
  db: ControlDatabase,
  siteId: string,
  linkId: string,
  now = Date.now(),
): { revoked: true } {
  const result = db.sqlite
    .query(
      "UPDATE site_share_links SET revoked_at=? WHERE id=? AND site_id=? AND revoked_at IS NULL",
    )
    .run(now, linkId, siteId);
  if (!result.changes) throw new HttpError(404, "Share link not found");
  return { revoked: true };
}

/** Resolves an active (non-revoked, non-expired) share link by slug. Never exposes password hashes. */
export function resolveShareLinkBySlug(
  db: ControlDatabase,
  slug: string,
  now = Date.now(),
): ShareLink | null {
  if (!slug || slug.length > 100) return null;
  const row = db.sqlite
    .query<ShareLinkRow, [string, number]>(
      `${selectPublic} WHERE slug=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(slug, now);
  return row ? projectRow(row) : null;
}

/**
 * Verifies a password against an active password-protected share link without ever returning
 * the stored password hash outside the DB module. Runs scrypt asynchronously off the event loop.
 */
export async function verifyShareLinkAccessPassword(
  db: ControlDatabase,
  slug: string,
  password: string,
  now = Date.now(),
): Promise<ShareLink | null> {
  if (!slug || slug.length > 100 || typeof password !== "string" || !password)
    return null;
  const row = db.sqlite
    .query<ShareLinkWithHashRow, [string, number]>(
      `SELECT
         id,
         site_id siteId,
         name,
         slug,
         password_hash passwordHash,
         CASE WHEN password_hash IS NOT NULL THEN 1 ELSE 0 END hasPassword,
         segment_id segmentId,
         locked_period lockedPeriod,
         allow_embed allowEmbed,
         expires_at expiresAt,
         revoked_at revokedAt,
         created_at createdAt
       FROM site_share_links
       WHERE slug=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(slug, now);
  if (!row || !row.passwordHash) return null;
  if (!(await verifyShareLinkPassword(password, row.passwordHash))) return null;
  return projectRow(row);
}

/** Loads the locked segment filters for a share link, or null if the segment was deleted. */
export function resolveShareLinkSegment(
  db: ControlDatabase,
  siteId: string,
  segmentId: string,
): ResolvedShareLinkSegment | null {
  const row = db.sqlite
    .query<{ id: string; name: string; filters: string }, [string, string]>(
      "SELECT id, name, filters FROM segments WHERE id=? AND site_id=?",
    )
    .get(segmentId, siteId);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    filters: validFilters(JSON.parse(row.filters)),
  };
}

/**
 * Resolves a share link's locked segment policy with fail-closed semantics:
 * - If the link was created without a locked segment, returns `{ required: false }`.
 * - If the live segment still exists, returns its filters.
 * - If the live segment was deleted, enforces the immutable `locked_filters` snapshot captured at creation.
 * - If `requires_segment` is set (or `segment_id` pointed to a missing segment) and no valid
 *   `locked_filters` snapshot exists, returns `{ required: true, missing: true }` so callers FAIL CLOSED.
 */
export function resolveShareLinkLockState(
  db: ControlDatabase,
  siteId: string,
  linkId: string,
): ShareLinkLockState {
  const row = db.sqlite
    .query<
      {
        segmentId: string | null;
        lockedFilters: string | null;
        lockedSegmentName: string | null;
        requiresSegment: number;
      },
      [string, string]
    >(
      `SELECT
         segment_id segmentId,
         locked_filters lockedFilters,
         locked_segment_name lockedSegmentName,
         requires_segment requiresSegment
       FROM site_share_links
       WHERE id=? AND site_id=?`,
    )
    .get(linkId, siteId);
  if (!row) return { required: true, missing: true };
  if (!row.requiresSegment && !row.segmentId && row.lockedFilters === null) {
    return { required: false };
  }
  if (row.segmentId) {
    const live = resolveShareLinkSegment(db, siteId, row.segmentId);
    if (live) {
      return { required: true, missing: false, segment: live };
    }
  }
  if (row.lockedFilters !== null) {
    try {
      const filters = validFilters(JSON.parse(row.lockedFilters));
      return {
        required: true,
        missing: false,
        segment: {
          id: row.segmentId ?? `snapshot:${linkId}`,
          name: row.lockedSegmentName ?? "Locked segment",
          filters,
        },
      };
    } catch {
      return { required: true, missing: true };
    }
  }
  return { required: true, missing: true };
}
