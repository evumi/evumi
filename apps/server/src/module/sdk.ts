import { Elysia } from "elysia";
import { createAnnotation, grantSite, grantSites, integrationGrant, setIntegrationGrantSites, siteAnnotations, siteGoals, touchIntegrationGrant } from "@evumi/db";
import { sdkResourceIdentifier } from "@evumi/auth/server";
import {
  HttpError,
  dimensions,
  object,
  string,
  normalizeDomain,
  validTimezone,
  type Annotation,
  type OverviewMetrics,
  type ReportDimension,
  type Site,
} from "@evumi/shared";
import packageInfo from "../../../../package.json";
import { authPlugin } from "../plugins/auth";
import { userPrincipal, type ReportPrincipal } from "../services/report-principal";
import { ReportService } from "../services/reports";
import { ensureInstanceIdentity, identityKey } from "../services/instance-identity";
import type { ServerServices } from "../services";
import { InvalidField, RateLimitError } from "./sdk-errors";
import { correlation } from "./ingest";
import { siteMatch, type SiteMatch } from "../services/sdk-grants";

const apiVersion = "1.0";
const maxBodyBytes = 32 * 1024;
const maxRangeMs = 366 * 86400000;
const dayMs = 86400000;
const burst = 60;

const statusTtlMs = 60000;
const statusConcurrency = 4;
const maxStatusEntries = 10000;

/** 240 queries a minute per user with a burst of 60. Enforced per process. */
export class UserRateLimit {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private swept = 0;
  get size() {
    return this.buckets.size;
  }
  take(key: string, now = Date.now()) {
    // A bucket idle long enough to refill is the same as a missing one, so drop it.
    if (now - this.swept > 60000) {
      this.swept = now;
      for (const [k, b] of this.buckets) if (b.tokens + ((now - b.at) * 4) / 1000 >= burst) this.buckets.delete(k);
    }
    const bucket = this.buckets.get(key) ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) * 4) / 1000);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) throw new RateLimitError(Math.ceil((1 - bucket.tokens) / 4));
    bucket.tokens -= 1;
  }
}

type Card = (principal: ReportPrincipal, siteId: string, body: unknown) => unknown;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const cardNames = ["overview", "metrics", "current-visitors", "breakdown", "goals", "properties", "property-values", "details"];

// Hosts see what and when, not which member or key added an annotation.
const sdkAnnotation = (a: Annotation) => ({
  id: a.id, timestamp: a.timestamp, text: a.text, source: a.source, createdAt: a.createdAt, updatedAt: a.updatedAt,
});

function checkRange(body: unknown) {
  const value = object(body);
  if (value.start !== undefined && value.end !== undefined && Number(value.end) - Number(value.start) > maxRangeMs)
    throw new InvalidField("end", "Date range must be at most 366 days");
}

export function sdkModule({ auth, db, analytics, config }: ServerServices) {
  const reports = new ReportService(db, analytics);
  const audience = sdkResourceIdentifier(config.appUrl);
  const limit = new UserRateLimit();
  const fixedCards = new Map<string, Card>([
    ["overview", (p, id, b) => reports.overviewCard(p, id, b)],
    ["metrics", (p, id, b) => reports.overviewMetrics(p, id, b)],
    ["current-visitors", (p, id, b) => reports.currentVisitors(p, id, b)],
    ["goals", (p, id, b) => reports.goals(p, id, b)],
    ["properties", (p, id, b) => reports.properties(p, id, b)],
    ["property-values", (p, id, b) => reports.propertyValues(p, id, b)],
    ["details/pages", (p, id, b) => reports.details(p, id, b, "pages")],
    ["details/events", (p, id, b) => reports.details(p, id, b, "events")],
  ]);
  const card = (name: string): Card | undefined => {
    if (!name.startsWith("breakdown/")) return fixedCards.get(name);
    const dimension = name.slice("breakdown/".length);
    if (!(dimensions as readonly string[]).includes(dimension) && dimension !== "goal" && !dimension.startsWith("prop:"))
      return undefined;
    return (p, id, b) => reports.breakdown(p, id, b, dimension as ReportDimension);
  };
  const meta = {
    name: "Evumi",
    version: packageInfo.version,
    api: { versions: [apiVersion], deprecated: [] },
    cards: cardNames,
    dimensions: [...dimensions],
    limits: { maxRangeDays: 366, maxFilters: 12, maxLimit: 100 },
  };

  // Same message for a missing site and one in another team, so existence is not revealed.
  const siteFor = (userId: string, siteId: string): Site => {
    try {
      return db.site(userId, siteId);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new HttpError(404, "Site not found");
      throw error;
    }
  };
  const summary = (site: Site) => ({
    id: site.id,
    domain: site.domain,
    timezone: site.timezone,
    goals: siteGoals(db, site.id).map((g) => ({ id: g.id, name: g.name })),
    features: {},
  });

  // Up to two analytics queries per site, so a site list is cached briefly and read a few at a time.
  const statuses = new Map<string, { at: number; status: ReturnType<typeof readDataStatus> }>();
  function dataStatus(site: Site) {
    const now = Date.now();
    const cached = statuses.get(site.id);
    if (cached && now - cached.at < statusTtlMs) return cached.status;
    if (statuses.size >= maxStatusEntries)
      for (const [id, entry] of statuses) if (now - entry.at >= statusTtlMs) statuses.delete(id);
    if (statuses.size >= maxStatusEntries) statuses.clear();
    const status = readDataStatus(site);
    statuses.set(site.id, { at: now, status });
    status.catch(() => statuses.delete(site.id));
    return status;
  }

  // Approximation for v1: a 7-day window, then all time. lastEventDay is null until it can be read cheaply.
  async function readDataStatus(site: Site) {
    const end = Date.now();
    const totals = (start: number) =>
      analytics("/overview-totals", {
        teamId: site.teamId, siteId: site.id, timezone: site.timezone, start, end, includeImported: true,
      }) as Promise<Pick<OverviewMetrics, "events"> | null>;
    if ((await totals(end - 7 * dayMs))?.events) return "receiving";
    return (await totals(0))?.events ? "stale" : "empty";
  }

  async function sites(userId: string, domain: string | undefined) {
    if (domain !== undefined && (!domain.trim() || domain.length > 253))
      throw new InvalidField("domain", "Invalid domain");
    const host = domain?.trim().toLowerCase();
    const aliased = new Set(
      host === undefined
        ? []
        : db.sqlite
            .query<{ site_id: string }, [string]>("SELECT site_id FROM site_domains WHERE domain=?")
            .all(host)
            .map((row) => row.site_id),
    );
    const visible = db.accessibleTeams(userId).flatMap((team) => db.sites(userId, team.id));
    const matched = visible.flatMap<{ site: Site; match?: SiteMatch }>((site) => {
      if (host === undefined) return [{ site, match: undefined }];
      const match = siteMatch(site, host, aliased);
      return match ? [{ site, match }] : [];
    });
    const items = await mapLimit(matched, statusConcurrency, async ({ site, match }) => ({
        id: site.id,
        domain: site.domain,
        timezone: site.timezone,
        ...(host === undefined ? {} : { match }),
        dataStatus: await dataStatus(site),
        lastEventDay: null,
      }));
    return { items };
  }

  function parseBody({ request, contentType }: { request: Request; contentType?: string }) {
    if (contentType !== "application/json") return;
    return request.text().then((text) => {
      if (Buffer.byteLength(text) > maxBodyBytes) throw new HttpError(400, "Request body is too large");
      try {
        return JSON.parse(text);
      } catch {
        throw new HttpError(400, "Invalid JSON body");
      }
    });
  }

  // SDK tokens are audience-bound to the SDK resource, so MCP tokens cannot read reports through this module.
  async function bearerPrincipal(request: Request): Promise<ReportPrincipal> {
    const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) throw new HttpError(401, "Please sign in");
    // One line per rejected token so an operator can tell why a host is refused; never the token itself.
    const invalid = (reason: string, clientId?: unknown) => {
      console.log(JSON.stringify({
        event: "sdk_auth",
        outcome: "rejected",
        reason,
        clientId: typeof clientId === "string" && clientId.length <= 200 ? clientId : undefined,
        method: request.method,
        path: new URL(request.url).pathname,
        requestId: correlation(request.headers.get("x-request-id")),
        ray: correlation(request.headers.get("cf-ray")),
      }));
      return new HttpError(401, "Invalid access token");
    };
    let claims;
    try {
      claims = await auth.api.verifyMcpAccessToken({ body: { token } });
    } catch {
      throw invalid("token_unverified");
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const tokenScopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    if (typeof claims.client_id !== "string") throw invalid("no_client");
    if (!audiences.includes(audience)) throw invalid("audience", claims.client_id);
    if (!tokenScopes.includes("reports:read")) throw invalid("scope", claims.client_id);
    const stored = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("base64url");
    const row = db.sqlite
      .query<{ referenceId: string | null; clientId: string }, [string]>(
        'SELECT "referenceId", "clientId" FROM "oauthAccessToken" WHERE "token"=?',
      )
      .get(stored);
    if (!row) throw invalid("token_unknown", claims.client_id);
    if (!row.referenceId) throw invalid("no_grant", claims.client_id);
    const grant = integrationGrant(db, row.referenceId);
    if (!grant) throw invalid("grant_missing", claims.client_id);
    if (grant.revokedAt) throw invalid("grant_revoked", claims.client_id);
    if (grant.clientId !== row.clientId || row.clientId !== claims.client_id) throw invalid("client_mismatch", claims.client_id);
    touchIntegrationGrant(db, grant.id, Date.now());
    return { kind: "grant", grantId: grant.id, teamId: grant.teamId, siteIds: grant.siteIds, scopes: grant.scopes.filter((scope) => tokenScopes.includes(scope)) };
  }

  async function readerPrincipal(request: Request): Promise<ReportPrincipal> {
    if (request.headers.has("authorization")) return bearerPrincipal(request);
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) throw new HttpError(401, "Please sign in");
    return userPrincipal(session.user.id);
  }

  return new Elysia({ name: "evumi-sdk", prefix: "/sdk/v1", aot: false })
    .use(authPlugin(auth))
    .macro({
      sdkReader: {
        async resolve({ request }) {
          return { principal: await readerPrincipal(request) };
        },
      },
    })
    .onRequest(({ set }) => {
      set.headers["evumi-api-version"] = apiVersion;
      set.headers["cache-control"] = "private, no-store";
    })
    .onParse(parseBody)
    .get("/meta", () => meta)
    .guard({ sdkReader: true }, (app) =>
      app
        .get("/grant", ({ principal }) => {
          if (principal.kind !== "grant") throw new HttpError(404, "Grant not found");
          const team = db.sqlite.query<{ id: string; name: string }, [string]>("SELECT id, name FROM teams WHERE id=?").get(principal.teamId);
          if (!team) throw new HttpError(401, "Invalid access token");
          const identity = db.sqlite.query<{ instance_id: string }, []>("SELECT instance_id FROM instance_identity WHERE id=1").get();
          const instanceId = identity?.instance_id ?? ensureInstanceIdentity(db, identityKey()).instanceId;
          return {
            grantId: principal.grantId,
            instanceId,
            team,
            scopes: principal.scopes,
            sites: grantSites(db, principal).map((site) => ({
              id: site.id, domain: site.domain, timezone: site.timezone,
              aliases: db.sqlite.query<{ domain: string }, [string]>("SELECT domain FROM site_domains WHERE site_id=? ORDER BY domain").all(site.id).map((row) => row.domain),
            })),
          };
        })
        .post("/sites", ({ principal, body, set }) => {
          if (principal.kind !== "grant" || !principal.scopes.includes("sites:write")) {
            set.status = 403;
            return { error: "insufficient_scope" };
          }
          const input = object(body);
          const domain = normalizeDomain(string(input.domain, "domain", 253));
          const timezone = validTimezone(input.timezone ?? "UTC");
          const externalRef = string(input.externalRef, "externalRef", 200);
          const grant = integrationGrant(db, principal.grantId);
          if (!grant || grant.revokedAt !== null || !grant.approvedBy) throw new HttpError(403, "Grant unavailable");
          // Grants without a recorded host domain (legacy NULL or empty) must be authorized again.
          if (!grant.siteHint || normalizeDomain(grant.siteHint) !== domain) {
            set.status = 403;
            return { error: "domain_outside_grant" };
          }
          return db.sqlite.transaction(() => {
            const existing = db.sqlite.query<{ site_id: string }, [string, string]>(
              "SELECT site_id FROM site_external_refs WHERE client_id=? AND external_ref=?",
            ).get(grant.clientId, externalRef);
            if (existing) {
              const site = db.sqlite.query<Site, [string, string]>(
                "SELECT id, team_id teamId, domain, timezone, created_at createdAt FROM sites WHERE id=? AND team_id=?",
              ).get(existing.site_id, grant.teamId);
              if (!site || !grant.siteIds.includes(site.id)) {
                set.status = 409;
                return { error: "conflict" };
              }
              return { id: site.id, domain: site.domain, timezone: site.timezone };
            }
            if (db.resolveDomain(domain)) {
              set.status = 409;
              return { error: "conflict" };
            }
            const site = db.asMachine(() => db.createSite(grant.approvedBy!, grant.teamId, domain, timezone));
            db.sqlite.query("INSERT INTO site_external_refs (client_id, external_ref, site_id, created_at) VALUES (?, ?, ?, ?)")
              .run(grant.clientId, externalRef, site.id, Date.now());
            setIntegrationGrantSites(db, grant.id, [...grant.siteIds, site.id]);
            set.status = 201;
            return { id: site.id, domain: site.domain, timezone: site.timezone };
          })();
        })
        .get("/sites/:id", ({ principal, params }) => {
          limit.take(principal.kind === "user" ? principal.userId ?? "anonymous" : principal.grantId);
          const site = principal.kind === "grant"
            ? grantSite(db, principal, params.id)
            : siteFor(principal.userId!, params.id);
          if (!site) throw new HttpError(404, "Site not found");
          return summary(site);
        })
        .get("/sites/:id/annotations", ({ principal, params, query }) => {
          limit.take(principal.kind === "user" ? principal.userId ?? "anonymous" : principal.grantId);
          const site = principal.kind === "grant"
            ? grantSite(db, principal, params.id)
            : siteFor(principal.userId!, params.id);
          if (!site) throw new HttpError(404, "Site not found");
          const page = siteAnnotations(db, site.id, { start: query.start, end: query.end, limit: query.limit });
          return { items: page.annotations.map(sdkAnnotation), hasMore: page.hasMore };
        })
        // A host marks its own events (a deployment going live) on a granted site. It needs the
        // opt-in sites:write scope; externalRef makes retries return the first annotation.
        .post("/sites/:id/annotations", ({ principal, params, body, set }) => {
          if (principal.kind !== "grant" || !principal.scopes.includes("sites:write")) {
            set.status = 403;
            return { error: "insufficient_scope" };
          }
          limit.take(principal.grantId);
          const site = grantSite(db, principal, params.id);
          if (!site) throw new HttpError(404, "Site not found");
          const grant = integrationGrant(db, principal.grantId);
          if (!grant || grant.revokedAt !== null) throw new HttpError(401, "Invalid access token");
          const input = object(body);
          for (const key of Object.keys(input))
            if (!["text", "timestamp", "externalRef"].includes(key)) throw new InvalidField(key.slice(0, 40), "Unknown annotation field");
          const externalRef = input.externalRef === undefined ? undefined : string(input.externalRef, "externalRef", 200);
          const created = createAnnotation(db, { kind: "integration", clientId: grant.clientId }, site.id,
            { text: input.text, ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }) }, { externalRef });
          set.status = created.existing ? 200 : 201;
          return sdkAnnotation(created);
        })
        .post("/sites/:id/reports/*", ({ principal, params, body }) => {
          limit.take(principal.kind === "user" ? principal.userId ?? "anonymous" : principal.grantId);
          const run = card(params["*"]);
          if (!run) throw new HttpError(404, "Report card not found");
          if (principal.kind === "user" && principal.userId) siteFor(principal.userId, params.id);
          checkRange(body);
          return run(principal, params.id, body);
        }),
    )
    .guard({ auth: true })
    .get("/sites", ({ user, query }) => {
      limit.take(user.id);
      return sites(user.id, query.domain);
    });
}
