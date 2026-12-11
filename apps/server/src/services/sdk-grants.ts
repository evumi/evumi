import { createHash } from "node:crypto";
import { HttpError, object, string } from "@evumi/shared";
import {
  integrationGrant,
  integrationGrantsForTeam,
  revokeIntegrationGrant,
  setIntegrationGrantSites,
  twoFactorRequiredError,
  upsertIntegrationGrant,
} from "@evumi/db";
import { SDK_SCOPES, sdkResourceIdentifier, verifyOAuthQueryParams } from "@evumi/auth/server";
import { trustedAuthHeaders } from "./auth-request";
import type { ServerServices } from "./index";
import type { Site } from "@evumi/shared";

const managerRoles = ["owner", "admin"];
const maxSites = 100;

function scopeList(raw: string | null) {
  return (raw ?? "").split(" ").filter(Boolean);
}

export type DomainMatch = { teamId: string; site: Site };
export type SiteMatch = "exact" | "alias" | "parent";

/** How a site matches a host domain: its own domain, an alias, or the domain without `www.`. */
export function siteMatch(site: Site, host: string, aliased: Set<string>): SiteMatch | undefined {
  if (site.domain === host) return "exact";
  if (aliased.has(site.id)) return "alias";
  if (site.domain === host.replace(/^www\./, "")) return "parent";
  return undefined;
}

/**
 * The one site a host's domain names, with the rules of `GET /sites?domain=`: the only exact
 * domain, else the only alias, else the only site for the domain without `www.`. Ambiguity is no match.
 */
export function matchDomain(
  candidates: { teamId: string; site: Site }[],
  aliased: Set<string>,
  domain: string,
): DomainMatch | null {
  const host = domain.trim().toLowerCase();
  for (const tier of ["exact", "alias", "parent"] as const) {
    const found = candidates.filter((c) => siteMatch(c.site, host, aliased) === tier);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) return null;
  }
  return null;
}

function hostDomain(raw: string | null | undefined) {
  const domain = raw?.trim().toLowerCase();
  return domain && domain.length <= 253 ? domain : null;
}

export class SdkGrantService {
  private readonly audience: string;

  constructor(private services: ServerServices) {
    this.audience = sdkResourceIdentifier(services.config.appUrl);
  }

  private managedTeam(userId: string, teamId: string) {
    const membership = this.services.db.teams(userId).find((team) => team.id === teamId);
    if (!membership) throw new HttpError(404, "Team not found");
    if (membership.locked) throw twoFactorRequiredError();
    if (!managerRoles.includes(membership.role)) throw new HttpError(403, "Owner or admin role required");
    return membership;
  }

  private client(clientId: string) {
    const row = this.services.db.sqlite
      .query<{ name: string | null; redirectUris: string; scopes: string | null; managed: number }, [string]>(
        `SELECT name, "redirectUris", scopes,
          EXISTS(SELECT 1 FROM host_enrollments h WHERE h.client_id="clientId" AND h.status='active') AS managed
        FROM "oauthClient" WHERE "clientId"=? AND ("disabled" IS NULL OR "disabled"=0)`,
      )
      .get(clientId);
    if (!row) throw new HttpError(404, "Client not found");
    let redirectOrigin = "";
    try {
      redirectOrigin = new URL((JSON.parse(row.redirectUris) as string[])[0] ?? "").origin;
    } catch {}
    // Managed clients are the ones a host enrolled; dynamically registered clients stay external.
    return { id: clientId, name: row.name ?? clientId, managed: row.managed === 1, redirectOrigin };
  }

  private teamSites(userId: string, teamId: string, ids: unknown) {
    const teamSites = new Set(this.services.db.sites(userId, teamId).map((site) => site.id));
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > maxSites ||
      ids.some((id) => typeof id !== "string" || !teamSites.has(id))
    )
      throw new HttpError(400, "Choose sites you have access to.");
    return [...new Set(ids as string[])];
  }

  private managedTeams(userId: string) {
    const { db } = this.services;
    return db
      .accessibleTeams(userId)
      .filter((team) => managerRoles.includes(team.role))
      .map((team) => ({ team, sites: db.sites(userId, team.id) }));
  }

  /** The site for the host's domain among the teams the user manages. */
  private domainMatch(userId: string, domain: string, teams = this.managedTeams(userId)) {
    const aliased = new Set(
      this.services.db.sqlite
        .query<{ site_id: string }, [string]>("SELECT site_id FROM site_domains WHERE domain=?")
        .all(domain)
        .map((row) => row.site_id),
    );
    return matchDomain(
      teams.flatMap(({ team, sites }) => sites.map((site) => ({ teamId: team.id, site }))),
      aliased,
      domain,
    );
  }

  /**
   * A host gets exactly the site for the domain it names, never other sites of the team. With no
   * such site yet the grant starts empty, and only `sites:write` can fill it.
   */
  private approvedSites(userId: string, teamId: string, domain: string, scopes: string[], ids: unknown) {
    const match = this.domainMatch(userId, domain);
    const sent = Array.isArray(ids) ? ids : [];
    if (match) {
      if (match.teamId !== teamId || sent.length !== 1 || sent[0] !== match.site.id)
        throw new HttpError(400, "Only the site that matches the host domain can be authorized.");
      return [match.site.id];
    }
    if (!scopes.includes("sites:write")) throw new HttpError(400, "No Evumi site matches the host domain.");
    if (sent.length) throw new HttpError(400, "Only the site that matches the host domain can be authorized.");
    return [];
  }

  context(userId: string, raw: Record<string, string | undefined>) {
    const clientId = raw.client_id;
    if (!clientId) throw new HttpError(400, "Missing client");
    const scopes = scopeList(raw.scope ?? null);
    if (!scopes.includes("reports:read") || scopes.some((scope) => !SDK_SCOPES.includes(scope)))
      throw new HttpError(400, "Unsupported authorization scope");
    const domain = hostDomain(raw.evumi_site_hint);
    const managed = this.managedTeams(userId);
    const match = domain ? this.domainMatch(userId, domain, managed) : null;
    const teams = managed.map(({ team, sites }) => ({
      id: team.id,
      name: team.name,
      sites: sites.map((site) => ({ id: site.id, domain: site.domain })),
      preselectedSiteIds: match?.teamId === team.id ? [match.site.id] : [],
    }));
    return {
      client: this.client(clientId),
      scopes,
      domain,
      match: match ? { teamId: match.teamId, siteId: match.site.id, domain: match.site.domain } : null,
      teams,
    };
  }

  async consent(userId: string, request: Request, raw: unknown) {
    const { auth, db, config } = this.services;
    const body = object(raw);
    const query = string(body.oauth_query, "oauth_query", 16384);
    if (typeof body.accept !== "boolean") throw new HttpError(400, "Invalid consent");
    if (!(await verifyOAuthQueryParams(query, (await auth.$context).secret)))
      throw new HttpError(400, "The authorization request is invalid or has expired. Reconnect from the client.");
    const params = new URLSearchParams(query);
    const clientId = params.get("client_id");
    if (!clientId) throw new HttpError(400, "Missing client");
    const requested = scopeList(params.get("scope"));
    if (!requested.includes("reports:read") || requested.some((scope) => !SDK_SCOPES.includes(scope)))
      throw new HttpError(400, "Unsupported authorization scope");
    // The approver may drop scopes (sites:write is opt-in), never add them; omitted means the request without sites:write.
    const scopes = Array.isArray(body.scopes)
      ? requested.filter((scope) => (body.scopes as unknown[]).includes(scope))
      : requested.filter((scope) => scope !== "sites:write");
    if (!scopes.includes("reports:read")) throw new HttpError(400, "reports:read is required");
    const resources = params.getAll("resource");
    if (resources.length !== 1 || resources[0] !== this.audience)
      throw new HttpError(400, "Unsupported resource");

    let approval: { teamId: string; siteIds: string[]; siteHint: string } | undefined;
    if (body.accept) {
      const teamId = string(body.teamId, "teamId", 200);
      this.managedTeam(userId, teamId);
      // SDK hosts must name their domain; without it the grant could cover every team site.
      const siteHint = hostDomain(params.get("evumi_site_hint"));
      if (!siteHint) throw new HttpError(400, "Invalid site hint");
      const siteIds = this.approvedSites(userId, teamId, siteHint, scopes, body.siteIds);
      approval = { teamId, siteIds, siteHint };
    }

    const headers = new Headers(trustedAuthHeaders(request, this.services));
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json");
    headers.delete("content-length");
    const response = await auth.handler(
      new Request(new URL("/api/auth/oauth2/consent", config.appUrl), {
        method: "POST",
        headers,
        body: JSON.stringify({ accept: body.accept, oauth_query: query }),
      }),
    );
    if (!response.ok)
      throw new HttpError(response.status < 500 ? 400 : 503, "Authorization did not complete. Reconnect and try again.");
    const result = (await response.json()) as { redirect: boolean; url: string };
    const code = result.url ? new URL(result.url, config.appUrl).searchParams.get("code") : null;
    const reply = { redirectUri: result.url };
    if (!approval) return reply;
    if (!code) throw new HttpError(503, "Authorization did not complete. Reconnect and try again.");

    // The provider stores the code under sha256(code); the token exchange copies referenceId from that row.
    const identifier = createHash("sha256").update(code).digest("base64url");
    db.sqlite.transaction(() => {
      const row = db.sqlite
        .query<{ id: string; value: string }, [string]>("SELECT id, value FROM verification WHERE identifier=?")
        .get(identifier);
      if (!row) throw new HttpError(503, "Authorization did not complete. Reconnect and try again.");
      const value = JSON.parse(row.value);
      const grantId = upsertIntegrationGrant(db, { ...approval!, clientId, scopes, approvedBy: userId, now: Date.now() });
      db.sqlite.query("UPDATE verification SET value=?, updated_at=? WHERE id=?")
        .run(JSON.stringify({ ...value, referenceId: grantId }), Date.now(), row.id);
      // Only this page binds a code to a grant. A consent better-auth remembers would let the next
      // authorization skip it and issue a token with no grant, which every SDK call then rejects.
      db.sqlite.query('DELETE FROM "oauthConsent" WHERE "clientId"=? AND "userId"=?').run(clientId, userId);
    })();
    return reply;
  }

  list(userId: string, teamId: string) {
    this.managedTeam(userId, teamId);
    const { db } = this.services;
    const domains = new Map(db.sites(userId, teamId).map((site) => [site.id, site.domain]));
    const approvers = db.sqlite.query<{ name: string }, [string]>("SELECT name FROM user WHERE id=?");
    const items = integrationGrantsForTeam(db, teamId)
      .filter((grant) => grant.revokedAt === null)
      .map((grant) => {
        const client = this.client(grant.clientId);
        const approver = grant.approvedBy ? approvers.get(grant.approvedBy) : null;
        return {
          id: grant.id,
          clientName: client.name,
          redirectOrigin: client.redirectOrigin,
          managed: client.managed,
          sites: grant.siteIds.flatMap((id) => (domains.has(id) ? [{ id, domain: domains.get(id)! }] : [])),
          scopes: grant.scopes,
          approvedBy: grant.approvedBy && approver ? { id: grant.approvedBy, name: approver.name } : null,
          approverInTeam: grant.approverActive,
          approvedAt: grant.approvedAt,
          lastUsedAt: grant.lastUsedAt,
        };
      });
    return { items };
  }

  private activeGrant(teamId: string, grantId: string) {
    const grant = integrationGrant(this.services.db, grantId);
    if (!grant || grant.teamId !== teamId || grant.revokedAt !== null) throw new HttpError(404, "Grant not found");
    return grant;
  }

  updateSites(userId: string, teamId: string, grantId: string, raw: unknown) {
    this.managedTeam(userId, teamId);
    const grant = this.activeGrant(teamId, grantId);
    const siteIds = this.teamSites(userId, teamId, object(raw).siteIds);
    // A grant consented for a host domain stays limited to that domain's site.
    if (grant.siteHint) {
      const match = this.domainMatch(userId, grant.siteHint);
      if (!match || match.teamId !== teamId || siteIds.some((id) => id !== match.site.id))
        throw new HttpError(400, "Only the site that matches the host domain can be authorized.");
    }
    setIntegrationGrantSites(this.services.db, grantId, siteIds);
    return { ok: true };
  }

  revoke(userId: string, teamId: string, grantId: string) {
    this.managedTeam(userId, teamId);
    this.activeGrant(teamId, grantId);
    revokeIntegrationGrant(this.services.db, grantId, Date.now());
    return { ok: true };
  }
}
