import { createHmac, timingSafeEqual } from "node:crypto";
import { siteGoals, sitePreferences, type ControlDatabase } from "@evumi/db";
import {
  HttpError,
  defaultPublicSettings,
  maxReportFilters,
  object,
  validBreakdownOrder,
  validDimension,
  validFilters,
  validPublicSettings,
  validateReport,
  type ReportDimension,
  type ReportFilter,
  type Site,
} from "@evumi/shared";
import {
  lockedPeriodRange,
  type ShareLink,
  type ShareLinkAccess,
  type ShareLinkLockedPeriod,
  type ShareLinkSegmentSummary,
} from "../../../../packages/shared/src/share-links";
import {
  createShareLink,
  listShareLinks,
  resolveShareLinkBySlug,
  resolveShareLinkLockState,
  revokeShareLink,
  verifyShareLinkAccessPassword,
  type ResolvedShareLinkSegment,
} from "../../../../packages/db/src/share-links";
import type { AnalyticsClient } from "./analytics";
import { peerAddress } from "./identity";
import { authorizePublicReport, publicReportData } from "./public-reports";
import { trustedProxiesFromEnv } from "./trusted-proxies";

const COOKIE_PREFIX = "evumi-share-";
const COOKIE_DOMAIN_SEP = "evumi-share-unlock-v1\0";
const DEFAULT_UNLOCK_TTL_MS = 7 * 86_400_000;
const RATE_LIMIT_WINDOW_MS = 15 * 60_000;
const RATE_LIMIT_MAX_FAILURES = 10;
const RATE_LIMIT_MAX_BUCKETS = 10_000;

export function shareLinkCookieName(slug: string): string {
  return `${COOKIE_PREFIX}${slug}`;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export class ShareUnlockRateLimit {
  private buckets = new Map<string, { count: number; resetAt: number }>();
  private missingBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private secret: string,
    private maxAttempts = RATE_LIMIT_MAX_FAILURES,
    private windowMs = RATE_LIMIT_WINDOW_MS,
    private maxBuckets = RATE_LIMIT_MAX_BUCKETS,
  ) {}

  private key(ip: string, slug: string): string {
    return createHmac("sha256", this.secret)
      .update(`share-unlock-rl\0${ip}\0${slug}`)
      .digest("base64url");
  }

  private missingKey(ip: string): string {
    return createHmac("sha256", this.secret)
      .update(`share-unlock-missing-rl\0${ip}`)
      .digest("base64url");
  }

  private evictIfFull(
    map: Map<string, { count: number; resetAt: number }>,
    now: number,
  ): void {
    if (map.size < this.maxBuckets) return;
    for (const [k, entry] of map) {
      if (entry.resetAt <= now) map.delete(k);
    }
    while (map.size >= this.maxBuckets) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private checkBucket(
    map: Map<string, { count: number; resetAt: number }>,
    k: string,
    now: number,
  ): { retryAfterSeconds: number } | null {
    const entry = map.get(k);
    if (!entry) return null;
    if (entry.resetAt <= now) {
      map.delete(k);
      return null;
    }
    if (entry.count >= this.maxAttempts) {
      return {
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return null;
  }

  private recordInBucket(
    map: Map<string, { count: number; resetAt: number }>,
    k: string,
    now: number,
  ): void {
    const existing = map.get(k);
    if (existing && existing.resetAt > now) {
      existing.count += 1;
      // Refresh LRU position so active attackers are never evicted before older entries.
      map.delete(k);
      map.set(k, existing);
      return;
    }
    map.delete(k);
    this.evictIfFull(map, now);
    map.set(k, { count: 1, resetAt: now + this.windowMs });
  }

  check(ip: string, slug: string, now = Date.now()): { retryAfterSeconds: number } | null {
    return this.checkBucket(this.buckets, this.key(ip, slug), now);
  }

  checkMissing(ip: string, now = Date.now()): { retryAfterSeconds: number } | null {
    return this.checkBucket(this.missingBuckets, this.missingKey(ip), now);
  }

  recordFailure(ip: string, slug: string, now = Date.now()): void {
    this.recordInBucket(this.buckets, this.key(ip, slug), now);
  }

  /** Tracks 404 probes in a per-IP bucket so random nonexistent slugs cannot churn per-slug state. */
  recordMissing(ip: string, now = Date.now()): void {
    this.recordInBucket(this.missingBuckets, this.missingKey(ip), now);
  }

  clear(ip: string, slug: string): void {
    this.buckets.delete(this.key(ip, slug));
  }
}

export type ShareLinkServiceDeps = {
  db: ControlDatabase;
  analytics: AnalyticsClient;
  authSecret: string;
  appUrl: string;
  trustProxy: boolean;
  getPeer?: (request: Request) => string | undefined;
  rateLimit?: ShareUnlockRateLimit;
};

type SiteRow = {
  id: string;
  name: string;
  teamId: string;
  domain: string;
  timezone: string;
  createdAt: number;
  isPublic: number;
  isListed: number;
  publicSettings: string | null;
};

function pageOptions(
  input: Record<string, unknown>,
  defaultLimit: number,
  maxLimit: number,
  maxSearch: number,
) {
  const limit = input.limit ?? defaultLimit,
    offset = input.offset ?? 0,
    search = input.search ?? "";
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > maxLimit ||
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    (offset as number) > 100000 ||
    typeof search !== "string" ||
    search.length > maxSearch
  )
    throw new HttpError(400, "Invalid report search, offset or limit");
  return { limit: limit as number, offset: offset as number, search };
}

export class ShareLinkService {
  private rateLimit: ShareUnlockRateLimit;
  private trustedProxies = trustedProxiesFromEnv();

  constructor(private deps: ShareLinkServiceDeps) {
    this.rateLimit =
      deps.rateLimit ?? new ShareUnlockRateLimit(deps.authSecret);
  }

  private requireSiteAdmin(userId: string, siteId: string): Site {
    const site = this.deps.db.site(userId, siteId);
    this.deps.db.requireTeamAdmin(userId, site.teamId);
    return site;
  }

  list(userId: string, siteId: string): ShareLink[] {
    const site = this.requireSiteAdmin(userId, siteId);
    return listShareLinks(this.deps.db, site.id);
  }

  create(userId: string, siteId: string, body: unknown, now = Date.now()): Promise<ShareLink> {
    const site = this.requireSiteAdmin(userId, siteId);
    return createShareLink(this.deps.db, site.id, userId, body, now);
  }

  revoke(userId: string, siteId: string, linkId: string, now = Date.now()): { revoked: true } {
    const site = this.requireSiteAdmin(userId, siteId);
    return revokeShareLink(this.deps.db, site.id, linkId, now);
  }

  private signPayload(bodyB64: string): string {
    return createHmac("sha256", this.deps.authSecret)
      .update(COOKIE_DOMAIN_SEP + bodyB64)
      .digest("base64url");
  }

  mintUnlockToken(link: ShareLink, now = Date.now()): { token: string; maxAgeSeconds: number } {
    const defaultExp = now + DEFAULT_UNLOCK_TTL_MS;
    const exp = link.expiresAt ? Math.min(defaultExp, link.expiresAt) : defaultExp;
    const maxAgeSeconds = Math.max(1, Math.floor((exp - now) / 1000));
    const body = Buffer.from(
      JSON.stringify({
        id: link.id,
        slug: link.slug,
        createdAt: link.createdAt,
        exp,
      }),
    ).toString("base64url");
    return { token: `${body}.${this.signPayload(body)}`, maxAgeSeconds };
  }

  verifyUnlockToken(link: ShareLink, token: string | null, now = Date.now()): boolean {
    if (!token || token.length > 2048) return false;
    const dot = token.indexOf(".");
    if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return false;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!sig) return false;
    const expected = Buffer.from(this.signPayload(body));
    const actual = Buffer.from(sig);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return false;
    try {
      const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
        id?: unknown;
        slug?: unknown;
        createdAt?: unknown;
        exp?: unknown;
      };
      return (
        parsed.id === link.id &&
        parsed.slug === link.slug &&
        parsed.createdAt === link.createdAt &&
        typeof parsed.exp === "number" &&
        parsed.exp > now
      );
    } catch {
      return false;
    }
  }

  isUnlocked(link: ShareLink, request: Request, now = Date.now()): boolean {
    if (!link.hasPassword) return true;
    const token = readCookie(
      request.headers.get("cookie"),
      shareLinkCookieName(link.slug),
    );
    return this.verifyUnlockToken(link, token, now);
  }

  private internalSiteForLink(link: ShareLink): Site {
    const row = this.deps.db.sqlite
      .query<SiteRow, [string]>(
        `SELECT id, name, team_id teamId, domain, timezone, created_at createdAt,
                is_public isPublic, is_listed isListed, public_settings publicSettings
         FROM sites WHERE id=?`,
      )
      .get(link.siteId);
    if (!row) throw new HttpError(404, "Share link not found");
    const publicSettings = row.publicSettings
      ? validPublicSettings(JSON.parse(row.publicSettings))
      : defaultPublicSettings();
    const publicPath = `share/${link.slug}`;
    return {
      id: row.id,
      name: row.name,
      teamId: row.teamId,
      domain: row.domain,
      timezone: row.timezone,
      createdAt: row.createdAt,
      isPublic: Boolean(row.isPublic),
      isListed: Boolean(row.isListed),
      isDemo: false,
      publicAccess: true,
      publicSettings,
      publicPath,
      routeKey: publicPath,
      canEdit: false,
      canManage: false,
    };
  }

  private resolveLockedSegmentOrFail(link: ShareLink): ResolvedShareLinkSegment | null {
    const state = resolveShareLinkLockState(this.deps.db, link.siteId, link.id);
    if (!state.required) return null;
    if (state.missing) {
      throw new HttpError(410, "Locked segment no longer exists");
    }
    return state.segment;
  }

  private publicLockedSegment(link: ShareLink): ShareLinkSegmentSummary | null {
    const seg = this.resolveLockedSegmentOrFail(link);
    return seg ? { id: seg.id, name: seg.name } : null;
  }

  getAccess(slug: string, request: Request, now = Date.now()): ShareLinkAccess {
    const link = resolveShareLinkBySlug(this.deps.db, slug, now);
    if (!link) throw new HttpError(404, "Share link not found");
    const unlocked = this.isUnlocked(link, request, now);
    // Never leak site metadata, locked segment filters, or locked period before unlock.
    if (!unlocked) {
      return {
        slug: link.slug,
        name: link.name,
        requiresPassword: true,
        unlocked: false,
        allowEmbed: link.allowEmbed,
        lockedPeriod: null,
        lockedSegment: null,
        site: null,
      };
    }
    const internalSite = this.internalSiteForLink(link);
    return {
      slug: link.slug,
      name: link.name,
      requiresPassword: link.hasPassword,
      unlocked: true,
      allowEmbed: link.allowEmbed,
      lockedPeriod: link.lockedPeriod,
      lockedSegment: this.publicLockedSegment(link),
      site: this.deps.db.publicSiteView(internalSite),
    };
  }

  async unlock(
    slug: string,
    request: Request,
    body: unknown,
    now = Date.now(),
  ): Promise<{ unlocked: true; setCookie?: string }> {
    const input = object(body);
    const password =
      typeof input.password === "string" && input.password.length <= 128
        ? input.password
        : "";
    if (!password) throw new HttpError(400, "Password is required");

    const clientIp =
      peerAddress(
        request,
        this.deps.getPeer?.(request),
        this.deps.trustProxy,
        this.trustedProxies,
      ) || "direct";

    const limited =
      this.rateLimit.check(clientIp, slug, now) ??
      this.rateLimit.checkMissing(clientIp, now);
    if (limited) {
      const error = new HttpError(
        429,
        "Too many unlock attempts. Please try again later.",
        "rate_limited",
      );
      (error as HttpError & { retryAfter?: number }).retryAfter =
        limited.retryAfterSeconds;
      throw error;
    }

    const link = resolveShareLinkBySlug(this.deps.db, slug, now);
    if (!link) {
      this.rateLimit.recordMissing(clientIp, now);
      throw new HttpError(404, "Share link not found");
    }
    if (!link.hasPassword) return { unlocked: true };

    const verified = await verifyShareLinkAccessPassword(
      this.deps.db,
      slug,
      password,
      now,
    );
    if (!verified) {
      this.rateLimit.recordFailure(clientIp, slug, now);
      throw new HttpError(401, "Incorrect password");
    }

    this.rateLimit.clear(clientIp, slug);
    const { token, maxAgeSeconds } = this.mintUnlockToken(verified, now);
    const https = this.deps.appUrl.startsWith("https://");
    const sameSite = https && verified.allowEmbed ? "None" : "Lax";
    const secure = https ? "; Secure" : "";
    const setCookie = `${shareLinkCookieName(verified.slug)}=${token}; Path=/api/share-links/${verified.slug}; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}${secure}`;
    return { unlocked: true, setCookie };
  }

  private authorizeReport(
    slug: string,
    request: Request,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    now = Date.now(),
  ) {
    const link = resolveShareLinkBySlug(this.deps.db, slug, now);
    if (!link) throw new HttpError(404, "Share link not found");
    if (!this.isUnlocked(link, request, now))
      throw new HttpError(401, "Password required to access this share link");
    const site = this.internalSiteForLink(link);
    const lockedSegment = this.resolveLockedSegmentOrFail(link);
    const callerFilters: ReportFilter[] = validFilters(input.filters);
    // Validate caller-supplied filters against the site's public visibility rules.
    authorizePublicReport(site, input, callerFilters);
    const mergedFilters: ReportFilter[] = lockedSegment
      ? [...lockedSegment.filters, ...callerFilters]
      : callerFilters;
    if (mergedFilters.length > maxReportFilters)
      throw new HttpError(
        400,
        `Locked segment and additional filters together exceed ${maxReportFilters} filters`,
      );
    // Enforce lockedPeriod authoritatively on the server; overwrite any client start/end.
    const lockedRange =
      link.lockedPeriod && input.report !== "current-visitors"
        ? lockedPeriodRange(
            link.lockedPeriod as ShareLinkLockedPeriod,
            site.timezone,
            now,
          )
        : null;
    const prefs = this.deps.db.sqlite
      ? sitePreferences(this.deps.db, site.id)
      : undefined;
    const scope = validateReport({
      ...input,
      ...(lockedRange
        ? {
            start: lockedRange.start,
            end: lockedRange.end,
            interval: lockedRange.interval,
          }
        : {}),
      filters: mergedFilters,
      goalDefinitions: undefined,
      reportingCurrency: prefs?.reportingCurrency,
      exchangeRates: prefs?.exchangeRates,
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
    });
    if (scope.filters?.some((f) => f.dimension === "goal")) {
      scope.goalDefinitions = siteGoals(this.deps.db, site.id);
    }
    const read = async (path: string, payload: unknown) =>
      publicReportData(
        this.deps.db,
        site,
        await this.deps.analytics(path, payload, { signal }),
        input,
      );
    return { site, scope, read };
  }

  overviewCard(
    slug: string,
    request: Request,
    body: unknown,
    signal?: AbortSignal,
    now = Date.now(),
  ) {
    const { scope, read } = this.authorizeReport(
      slug,
      request,
      { ...object(body), report: "overview" },
      signal,
      now,
    );
    return read("/overview-card", scope);
  }

  overviewMetrics(
    slug: string,
    request: Request,
    body: unknown,
    signal?: AbortSignal,
    now = Date.now(),
  ) {
    const { scope, read } = this.authorizeReport(
      slug,
      request,
      { ...object(body), report: "overview" },
      signal,
      now,
    );
    return read("/overview-totals", scope);
  }

  currentVisitors(
    slug: string,
    request: Request,
    body: unknown,
    signal?: AbortSignal,
    end = Date.now(),
  ) {
    const { scope, read } = this.authorizeReport(
      slug,
      request,
      {
        filters: object(body).filters,
        report: "current-visitors",
        start: end - 300_000,
        end,
        interval: "minute",
        includeImported: false,
      },
      signal,
      end,
    );
    return read("/current-visitors", scope);
  }

  breakdown(
    slug: string,
    request: Request,
    dimensionRaw: string,
    body: unknown,
    signal?: AbortSignal,
    now = Date.now(),
  ) {
    const dimension: ReportDimension = validDimension(dimensionRaw);
    if (dimension === "goal")
      throw new HttpError(400, "Goals are filters, not a breakdown dimension");
    const input: Record<string, unknown> = {
      ...object(body),
      report: "breakdown",
      dimension,
    };
    const { scope, read } = this.authorizeReport(slug, request, input, signal, now);
    return read("/breakdown", {
      ...scope,
      dimension,
      ...pageOptions(input, 9, dimension === "country" ? 250 : 100, 2000),
      ...validBreakdownOrder(dimension, input),
    });
  }
}
