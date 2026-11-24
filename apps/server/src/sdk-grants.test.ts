import { afterAll, beforeAll, test, expect, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { createApp } from "./server";
import { originGatewayPolicy } from "./services/origin-gateway";
import { ensureInstanceIdentity } from "./services/instance-identity";
import type { ServerConfig } from "./types";
import type { IngestQueue } from "@evumi/queue";

const origin = "http://localhost:8787";
const audience = origin + "/api/sdk";
const redirectUri = "http://127.0.0.1:54321/callback";
const verifier = "b".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

// The app seals the instance identity with TOKEN_ENCRYPTION_KEY; pin it to this file's key so a
// developer's .env (which Bun loads) cannot break the fixtures.
const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
beforeAll(() => { process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64"); });
afterAll(() => { if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = previousKey; });

let fixtureNumber = 0;

async function fixture() {
  const peer = `192.0.2.${++fixtureNumber}`;
  const db = new ControlDatabase(":memory:");
  ensureInstanceIdentity(db, Buffer.alloc(32, 7));
  const config: ServerConfig = {
    appUrl: origin,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    allowSignup: true,
    trustProxy: false,
    internalSecret: crypto.randomUUID(),
    port: 8787,
    analyticsPort: 8788,
    analyticsUrl: "http://localhost:8788",
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    dataDir: "/tmp",
    importsDir: "/tmp",
  };
  const analyticsServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      await req.json();
      if (path === "/overview-totals") return Response.json({ events: 1 });
      return Response.json({ visitors: 3, rows: [], hasMore: false });
    },
  });
  config.analyticsUrl = analyticsServer.url.href.replace(/\/$/, "");
  const app = createApp({
    config,
    db,
    getPeer: () => peer,
    queue: {
      enqueue: async () => {},
      health: async () => {},
      teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }),
    } as unknown as IngestQueue,
  });
  const request = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(origin + path, init));
  const signUp = async (email: string) => {
    const response = await request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: email, email, password: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    const { user } = await response.json();
    const cookie = response.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    return { id: user.id as string, cookie };
  };
  const owner = await signUp("sdk-owner@example.test");
  const team = db.teams(owner.id)[0]!;
  const site = db.createSite(owner.id, team.id, "sdk.test", "UTC");
  const other = db.createSite(owner.id, team.id, "private.test", "UTC");
  const outsider = await signUp("sdk-outsider@example.test");
  const foreignTeam = db.createTeam(outsider.id, "Foreign");
  const foreignSite = db.createSite(outsider.id, foreignTeam.id, "foreign.test", "UTC");

  const register = async (body: Record<string, unknown>) => {
    const response = await request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        application_type: "native",
        redirect_uris: [redirectUri],
        response_types: ["code"],
        ...body,
      }),
    });
    expect(response.status).toBeLessThan(300);
    return response.json();
  };
  const sdkClient = await register({
    client_name: "Evumi SDK host",
    software_id: "evumi-analytics-host",
    token_endpoint_auth_method: "client_secret_basic",
    grant_types: ["authorization_code", "refresh_token"],
    scope: "reports:read sites:write offline_access",
  });
  const mcpClient = await register({
    client_name: "MCP client",
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    scope: "analytics:read offline_access",
  });

  const authorize = async (clientId: string, scope: string, resource: string, extra: Record<string, string> = {}) => {
    db.sqlite.query('DELETE FROM "oauthConsent" WHERE "clientId"=?').run(clientId);
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
      ...extra,
    });
    const response = await request("/api/auth/oauth2/authorize?" + params, {
      headers: { cookie: owner.cookie },
      redirect: "manual",
    });
    const target = response.headers.get("location")!;
    expect(target).toContain("/oauth/consent?");
    return new URL(target, origin).search.slice(1);
  };
  const exchange = async (clientId: string, secret: string | undefined, body: Record<string, string>) => {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (secret) headers.authorization = "Basic " + btoa(`${clientId}:${secret}`);
    return request("/api/auth/oauth2/token", {
      method: "POST",
      headers,
      body: new URLSearchParams({ client_id: clientId, ...body }),
    });
  };
  const sdkConsent = (oauthQuery: string, teamId: string, siteIds: string[], scopes?: string[]) =>
    request("/api/sdk/consent", {
      method: "POST",
      headers: { cookie: owner.cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ oauth_query: oauthQuery, accept: true, teamId, siteIds, scopes }),
    });
  // SDK hosts always name their domain; by default the domain of the one site being granted.
  const issueSdk = async (siteIds: string[], writable = false, hint?: string) => {
    const scopes = writable ? ["reports:read", "sites:write", "offline_access"] : ["reports:read", "offline_access"];
    const domain = hint ?? [site, other].find((s) => s.id === siteIds[0])!.domain;
    const query = await authorize(sdkClient.client_id, scopes.join(" "), audience, { evumi_site_hint: domain });
    const consent = await sdkConsent(query, team.id, siteIds, scopes);
    expect(consent.status).toBe(200);
    const callback = new URL((await consent.json()).redirectUri);
    const response = await exchange(sdkClient.client_id, sdkClient.client_secret, {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: audience,
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { access_token: string; refresh_token: string };
  };
  const sdk = (path: string, token: string, init: RequestInit = {}) =>
    request("/api" + path, {
      ...init,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(init.headers ?? {}) },
    });
  const range = () => ({ start: Date.now() - 86400000, end: Date.now() });
  const reportPost = (token: string, siteId: string) =>
    sdk(`/sdk/v1/sites/${siteId}/reports/overview`, token, { method: "POST", body: JSON.stringify(range()) });
  return {
    db, request, owner, team, site, other, foreignSite, sdkClient, mcpClient,
    authorize, exchange, sdkConsent, issueSdk, sdk, reportPost, cookie: owner.cookie,
    outsiderCookie: outsider.cookie,
    close: () => { db.close(); analyticsServer.stop(true); },
  };
}

test("SDK grant consent issues tokens bound to the grant and enforces site, revoke, team and audience rules", async () => {
  const f = await fixture();
  try {
    const issued = await f.issueSdk([f.site.id]);
    const grantRow = f.db.sqlite.query<{ id: string }, [string]>(
      "SELECT id FROM integration_grants WHERE team_id=?",
    ).get(f.team.id)!;

    const info = await f.sdk("/sdk/v1/grant", issued.access_token);
    expect(info.status).toBe(200);
    const grant = await info.json();
    expect(grant.grantId).toBe(grantRow.id);
    expect(grant.instanceId).toMatch(/^evi_/);
    expect(grant.team).toEqual({ id: f.team.id, name: f.team.name });
    expect(grant.sites.map((s: { id: string }) => s.id)).toEqual([f.site.id]);

    expect((await f.reportPost(issued.access_token, f.site.id)).status).toBe(200);
    expect((await f.reportPost(issued.access_token, f.other.id)).status).toBe(404);
    expect((await f.reportPost(issued.access_token, f.foreignSite.id)).status).toBe(404);

    const refreshed = await f.exchange(f.sdkClient.client_id, f.sdkClient.client_secret, {
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      resource: audience,
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string };
    expect((await f.sdk("/sdk/v1/grant", next.access_token)).status).toBe(200);

    const revoke = await f.request(`/api/teams/${f.team.id}/integrations/${grantRow.id}`, {
      method: "DELETE",
      headers: { cookie: f.cookie, origin },
    });
    expect(revoke.status).toBe(200);
    expect((await f.sdk("/sdk/v1/grant", next.access_token)).status).toBe(401);
    expect((await f.reportPost(issued.access_token, f.site.id)).status).toBe(401);

    const reissued = await f.issueSdk([f.other.id]);
    expect((await f.reportPost(reissued.access_token, f.other.id)).status).toBe(200);
    f.db.sqlite.query("DELETE FROM sites WHERE id=?").run(f.other.id);
    expect((await f.reportPost(reissued.access_token, f.other.id)).status).toBe(404);

    const team2 = f.db.createTeam(f.owner.id, "Doomed");
    const doomedSite = f.db.createSite(f.owner.id, team2.id, "doomed.test", "UTC");
    const doomed = await (async () => {
      const query = await f.authorize(f.sdkClient.client_id, "reports:read offline_access", audience, { evumi_site_hint: "doomed.test" });
      const consent = await f.sdkConsent(query, team2.id, [doomedSite.id]);
      expect(consent.status).toBe(200);
      const code = new URL((await consent.json()).redirectUri).searchParams.get("code")!;
      const response = await f.exchange(f.sdkClient.client_id, f.sdkClient.client_secret, {
        grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, resource: audience,
      });
      return (await response.json()) as { access_token: string };
    })();
    expect((await f.reportPost(doomed.access_token, doomedSite.id)).status).toBe(200);
    f.db.sqlite.run("PRAGMA foreign_keys=OFF");
    f.db.sqlite.query("DELETE FROM integration_grants WHERE team_id=?").run(team2.id);
    f.db.sqlite.query("DELETE FROM sites WHERE team_id=?").run(team2.id);
    f.db.sqlite.query("DELETE FROM memberships WHERE team_id=?").run(team2.id);
    f.db.sqlite.query("DELETE FROM teams WHERE id=?").run(team2.id);
    f.db.sqlite.run("PRAGMA foreign_keys=ON");
    expect((await f.reportPost(doomed.access_token, doomedSite.id)).status).toBe(401);

    const listed = await f.request(`/api/teams/${f.team.id}/integrations`, { headers: { cookie: f.cookie } });
    expect(listed.status).toBe(200);
    const foreignList = await f.request(`/api/teams/${f.team.id}/integrations`, { headers: { cookie: f.outsiderCookie } });
    expect(foreignList.status).toBe(404);
  } finally {
    f.close();
  }
});

test("single-site SDK summaries accept sessions or exact bearer grants", async () => {
  const f = await fixture();
  try {
    const issued = await f.issueSdk([f.site.id]);
    const path = `/sdk/v1/sites/${f.site.id}`;
    const gateway = originGatewayPolicy({ secret: "gateway-fixture-secret-".repeat(2), appUrl: origin });
    const throughGateway = async (token: string) => {
      const decision = gateway(new Request(origin + "/api" + path, {
        headers: { authorization: "Bearer " + token },
      }));
      expect(decision.kind).toBe("application");
      if (decision.kind === "reject") throw new Error("SDK site request rejected by gateway");
      return f.request("/api" + path, { headers: decision.headers });
    };
    const summary = await throughGateway(issued.access_token);
    expect(summary.status).toBe(200);
    expect(await summary.json()).toEqual({
      id: f.site.id, domain: f.site.domain, timezone: f.site.timezone, goals: [], features: {},
    });
    expect(summary.headers.get("cache-control")).toBe("private, no-store");
    expect(summary.headers.get("evumi-api-version")).toBe("1.0");
    for (const id of [f.other.id, f.foreignSite.id, "missing-site"]) {
      const hidden = await f.sdk(`/sdk/v1/sites/${id}`, issued.access_token);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: { code: "not_found", message: "Site not found" } });
    }
    expect((await f.sdk("/sdk/v1/sites", issued.access_token)).status).toBe(401);
    expect((await f.request("/api" + path)).status).toBe(401);
    expect((await throughGateway("invalid-token")).status).toBe(401);
    // A cookie must not rescue an invalid bearer credential.
    expect((await f.sdk(path, "invalid-token", { headers: { cookie: f.cookie } })).status).toBe(401);
    const session = await f.request("/api" + path, { headers: { cookie: f.cookie } });
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({
      id: f.site.id, domain: f.site.domain, timezone: f.site.timezone, goals: [], features: {},
    });
    expect((await f.request("/api/sdk/v1/sites", { headers: { cookie: f.cookie } })).status).toBe(200);
    const grant = await (await f.sdk("/sdk/v1/grant", issued.access_token)).json();
    const revoke = await f.request(`/api/teams/${f.team.id}/integrations/${grant.grantId}`, {
      method: "DELETE", headers: { cookie: f.cookie, origin },
    });
    expect(revoke.status).toBe(200);
    expect((await throughGateway(issued.access_token)).status).toBe(401);
  } finally {
    f.close();
  }
});

test("MCP and SDK tokens are rejected by each other's endpoints", async () => {
  const f = await fixture();
  try {
    const query = await f.authorize(f.mcpClient.client_id, "analytics:read offline_access", origin + "/api/mcp");
    const consent = await f.request("/api/mcp/consent", {
      method: "POST",
      headers: { cookie: f.cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ oauth_query: query, accept: true, siteIds: [f.site.id] }),
    });
    expect(consent.status).toBe(200);
    const code = new URL((await consent.json()).url).searchParams.get("code")!;
    const mcp = (await (await f.exchange(f.mcpClient.client_id, undefined, {
      grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, resource: origin + "/api/mcp",
    })).json()) as { access_token: string };

    expect((await f.sdk("/sdk/v1/grant", mcp.access_token)).status).toBe(401);
    expect((await f.sdk(`/sdk/v1/sites/${f.site.id}`, mcp.access_token)).status).toBe(401);
    expect((await f.reportPost(mcp.access_token, f.site.id)).status).toBe(401);

    const sdk = await f.issueSdk([f.site.id]);
    const rpc = await f.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + sdk.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(rpc.status).toBe(401);
  } finally {
    f.close();
  }
});

test("consent context lists managed teams with the hinted site and the grant list can be edited", async () => {
  const f = await fixture();
  try {
    const viewerTeam = f.db.createTeam(f.owner.id, "Viewer team");
    f.db.sqlite.query("UPDATE memberships SET role='viewer' WHERE team_id=? AND user_id=?").run(viewerTeam.id, f.owner.id);
    const params = new URLSearchParams({
      client_id: f.sdkClient.client_id,
      scope: "reports:read sites:write offline_access",
      evumi_site_hint: "SDK.test",
    });
    const response = await f.request("/api/sdk/consent/context?" + params, { headers: { cookie: f.cookie } });
    expect(response.status).toBe(200);
    const context = await response.json();
    expect(context.client).toEqual({
      id: f.sdkClient.client_id, name: "Evumi SDK host", managed: false, redirectOrigin: "http://127.0.0.1:54321",
    });
    expect(context.teams.map((t: { id: string }) => t.id)).toEqual([f.team.id]);
    expect(context.teams[0].preselectedSiteIds).toEqual([f.site.id]);
    expect(context.teams[0].sites).toHaveLength(2);
    expect(context.domain).toBe("sdk.test");
    expect(context.match).toEqual({ teamId: f.team.id, siteId: f.site.id, domain: "sdk.test" });

    const foreign = await f.request("/api/sdk/consent/context?" + params, { headers: { cookie: f.outsiderCookie } });
    const foreignTeams = (await foreign.json()).teams as { id: string; preselectedSiteIds: string[] }[];
    expect(foreignTeams.some((t) => t.id === f.team.id)).toBe(false);
    expect(foreignTeams.flatMap((t) => t.preselectedSiteIds)).toEqual([]);

    // sites:write stays off unless the approver keeps it; requested scopes cannot be widened.
    const query = await f.authorize(f.sdkClient.client_id, "reports:read sites:write offline_access", audience, { evumi_site_hint: "sdk.test" });
    const consent = await f.sdkConsent(query, f.team.id, [f.site.id], ["reports:read", "offline_access", "analytics:read"]);
    expect(consent.status).toBe(200);
    const listed = await f.request(`/api/teams/${f.team.id}/integrations`, { headers: { cookie: f.cookie } });
    const { items } = await listed.json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      clientName: "Evumi SDK host",
      redirectOrigin: "http://127.0.0.1:54321",
      managed: false,
      sites: [{ id: f.site.id, domain: "sdk.test" }],
      scopes: ["reports:read", "offline_access"],
      approvedBy: { id: f.owner.id },
      approverInTeam: true,
      lastUsedAt: null,
    });

    // A client a host enrolled is managed while its enrollment is active.
    f.db.sqlite
      .query("INSERT INTO host_enrollments (client_id,host_kind,account_id,account_name,panel_url,provider_id,enrolled_at,last_seen_at) VALUES (?,'berth','a','A','https://panel.test','p',0,0)")
      .run(f.sdkClient.client_id);
    const enrolled = await f.request("/api/sdk/consent/context?" + params, { headers: { cookie: f.cookie } });
    expect((await enrolled.json()).client.managed).toBe(true);
    f.db.sqlite.query("UPDATE host_enrollments SET status='deregistered' WHERE client_id=?").run(f.sdkClient.client_id);
    const deregistered = await f.request("/api/sdk/consent/context?" + params, { headers: { cookie: f.cookie } });
    expect((await deregistered.json()).client.managed).toBe(false);

    const patch = (siteIds: string[], cookie = f.cookie) =>
      f.request(`/api/teams/${f.team.id}/integrations/${items[0].id}`, {
        method: "PATCH",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ siteIds }),
      });
    expect((await patch([f.foreignSite.id])).status).toBe(400);
    expect((await patch([])).status).toBe(400);
    expect((await patch([f.site.id], f.outsiderCookie)).status).toBe(404);
    // The grant was consented for sdk.test, so only that site can be granted.
    expect((await patch([f.other.id])).status).toBe(400);
    expect((await patch([f.site.id])).status).toBe(200);
    // A legacy grant without a host domain can still be edited across the team's sites.
    f.db.sqlite.query("UPDATE integration_grants SET site_hint='' WHERE id=?").run(items[0].id);
    expect((await patch([f.other.id])).status).toBe(200);
    const after = await (await f.request(`/api/teams/${f.team.id}/integrations`, { headers: { cookie: f.cookie } })).json();
    expect(after.items[0].sites).toEqual([{ id: f.other.id, domain: "private.test" }]);
  } finally {
    f.close();
  }
});

test("a host that names its domain is granted only that domain's site", async () => {
  const f = await fixture();
  try {
    const scope = "reports:read sites:write offline_access";
    const hinted = (domain: string) => f.authorize(f.sdkClient.client_id, scope, audience, { evumi_site_hint: domain });

    expect(new URLSearchParams(await hinted("sdk.test")).get("evumi_site_hint")).toBe("sdk.test");
    expect((await f.sdkConsent(await hinted("sdk.test"), f.team.id, [f.other.id], ["reports:read"])).status).toBe(400);
    expect((await f.sdkConsent(await hinted("sdk.test"), f.team.id, [f.site.id, f.other.id], ["reports:read"])).status).toBe(400);
    expect((await f.sdkConsent(await hinted("www.sdk.test"), f.team.id, [f.site.id], ["reports:read"])).status).toBe(200);

    // No site yet: only a host allowed to create it may be approved, with no other site attached.
    expect((await f.sdkConsent(await hinted("new.test"), f.team.id, [], ["reports:read"])).status).toBe(400);
    expect((await f.sdkConsent(await hinted("new.test"), f.team.id, [f.site.id], ["reports:read", "sites:write"])).status).toBe(400);
    expect((await f.sdkConsent(await hinted("new.test"), f.team.id, [], ["reports:read", "sites:write"])).status).toBe(200);
    const grant = f.db.sqlite.query<{ site_ids: string; scopes: string }, [string]>(
      "SELECT site_ids, scopes FROM integration_grants WHERE team_id=? AND site_hint='new.test'",
    ).get(f.team.id)!;
    expect(JSON.parse(grant.site_ids)).toEqual([]);
    expect(grant.scopes.split(" ")).toContain("sites:write");
  } finally {
    f.close();
  }
});

test("hosts for different domains of one team keep separate grants", async () => {
  const f = await fixture();
  try {
    const first = await f.issueSdk([f.site.id]);
    const second = await f.issueSdk([f.other.id]);
    const grants = f.db.sqlite.query<{ site_hint: string; site_ids: string }, [string]>(
      "SELECT site_hint, site_ids FROM integration_grants WHERE team_id=? ORDER BY site_hint",
    ).all(f.team.id);
    expect(grants.map((g) => [g.site_hint, JSON.parse(g.site_ids)])).toEqual([
      ["private.test", [f.other.id]],
      ["sdk.test", [f.site.id]],
    ]);
    // Consenting for the second domain leaves the first host's access as it was.
    expect((await f.reportPost(first.access_token, f.site.id)).status).toBe(200);
    expect((await f.reportPost(first.access_token, f.other.id)).status).toBe(404);
    expect((await f.reportPost(second.access_token, f.other.id)).status).toBe(200);
    expect((await f.reportPost(second.access_token, f.site.id)).status).toBe(404);
    // Reconnecting the first domain updates its own grant instead of adding one.
    await f.issueSdk([f.site.id]);
    expect(f.db.sqlite.query("SELECT 1 FROM integration_grants WHERE team_id=?").all(f.team.id)).toHaveLength(2);
  } finally {
    f.close();
  }
});

test("site creation requires write permission and is idempotent", async () => {
  const f = await fixture();
  try {
    const readonly = await f.issueSdk([f.site.id]);
    const create = (token: string, domain: string, externalRef: string) => f.sdk("/sdk/v1/sites", token, {
      method: "POST", body: JSON.stringify({ domain, externalRef }),
    });
    expect((await create(readonly.access_token, "new.test", "berth:one")).status).toBe(403);
    const writable = await f.issueSdk([], true, "new.test");
    const first = await create(writable.access_token, "new.test", "berth:one");
    expect(first.status).toBe(201);
    const site = await first.json();
    const second = await create(writable.access_token, "new.test", "berth:one");
    expect(second.status).toBe(200);
    expect((await second.json()).id).toBe(site.id);
    const grant = await (await f.sdk("/sdk/v1/grant", writable.access_token)).json();
    expect(grant.sites.map((s: { id: string }) => s.id)).toContain(site.id);
    expect((await create(writable.access_token, "foreign.test", "berth:other")).status).toBe(403);
  } finally { f.close(); }
});

test("grant returns aliases only for granted team sites", async () => {
  const f = await fixture();
  try {
    f.db.sqlite.query("INSERT INTO site_domains (domain, site_id) VALUES (?, ?)").run("alias.sdk.test", f.site.id);
    f.db.sqlite.query("INSERT INTO site_domains (domain, site_id) VALUES (?, ?)").run("secret.foreign.test", f.foreignSite.id);
    const token = await f.issueSdk([f.site.id]);
    const response = await f.sdk("/sdk/v1/grant", token.access_token);
    expect(response.status).toBe(200);
    const grant = await response.json();
    expect(grant.sites).toHaveLength(1);
    expect(grant.sites[0].id).toBe(f.site.id);
    expect(grant.sites[0].aliases).toContain("alias.sdk.test");
    expect(JSON.stringify(grant)).not.toContain("secret.foreign.test");
  } finally { f.close(); }
});


test("site creation obeys the consented hint and legacy grants require reauthorization", async () => {
  const f = await fixture();
  try {
    const create = (token: string, domain: string, ref: string) => f.sdk("/sdk/v1/sites", token, {
      method: "POST", body: JSON.stringify({ domain, externalRef: ref }),
    });
    const initial = await f.issueSdk([], true, "www.new.test");
    expect((await create(initial.access_token, "other.test", "berth:other")).status).toBe(403);
    expect((await create(initial.access_token, "new.test", "berth:new")).status).toBe(201);
    f.db.sqlite.query("UPDATE integration_grants SET site_hint=NULL WHERE team_id=?").run(f.team.id);
    expect((await create(initial.access_token, "new.test", "berth:new")).status).toBe(403);
    const renewed = await f.issueSdk([], true, "another.test");
    expect((await create(renewed.access_token, "new.test", "berth:new")).status).toBe(403);
    expect((await create(renewed.access_token, "another.test", "berth:another")).status).toBe(201);
  } finally { f.close(); }
});

test("failed OAuth consent cannot change an existing grant", async () => {
  const f = await fixture();
  try {
    const original = await f.issueSdk([f.site.id]);
    const before = f.db.sqlite.query<{ site_ids: string; scopes: string; site_hint: string }, [string]>(
      "SELECT site_ids, scopes, site_hint FROM integration_grants WHERE team_id=?",
    ).get(f.team.id)!;
    const query = await f.authorize(f.sdkClient.client_id, "reports:read sites:write offline_access", audience, { evumi_site_hint: "sdk.test" });
    f.db.sqlite.exec("CREATE TRIGGER reject_consent_code BEFORE INSERT ON verification BEGIN SELECT RAISE(FAIL, 'test failure'); END");
    const response = await f.sdkConsent(query, f.team.id, [f.site.id], ["reports:read", "sites:write", "offline_access"]);
    expect(response.status).not.toBe(200);
    const after = f.db.sqlite.query<{ site_ids: string; scopes: string; site_hint: string }, [string]>(
      "SELECT site_ids, scopes, site_hint FROM integration_grants WHERE team_id=?",
    ).get(f.team.id)!;
    expect(after).toEqual(before);
    expect((await f.reportPost(original.access_token, f.other.id)).status).toBe(404);
  } finally { f.close(); }
});

test("grant update rolls back if binding the authorization code fails", async () => {
  const f = await fixture();
  try {
    const original = await f.issueSdk([f.site.id]);
    const before = f.db.sqlite.query<{ site_ids: string; scopes: string }, [string]>(
      "SELECT site_ids, scopes FROM integration_grants WHERE team_id=?",
    ).get(f.team.id)!;
    const query = await f.authorize(f.sdkClient.client_id, "reports:read sites:write offline_access", audience, { evumi_site_hint: "sdk.test" });
    f.db.sqlite.exec("CREATE TRIGGER reject_grant_binding BEFORE UPDATE ON verification WHEN NEW.value LIKE '%referenceId%' BEGIN SELECT RAISE(FAIL, 'test failure'); END");
    const response = await f.sdkConsent(query, f.team.id, [f.site.id], ["reports:read", "sites:write", "offline_access"]);
    expect(response.status).not.toBe(200);
    const after = f.db.sqlite.query<{ site_ids: string; scopes: string }, [string]>(
      "SELECT site_ids, scopes FROM integration_grants WHERE team_id=?",
    ).get(f.team.id)!;
    expect(after).toEqual(before);
    expect((await f.reportPost(original.access_token, f.other.id)).status).toBe(404);
  } finally { f.close(); }
});

test("SDK consent requires the host to name its domain", async () => {
  const f = await fixture();
  try {
    const scope = "reports:read sites:write offline_access";
    for (const extra of [{}, { evumi_site_hint: "" }, { evumi_site_hint: "   " }] as Record<string, string>[]) {
      const query = await f.authorize(f.sdkClient.client_id, scope, audience, extra);
      // Without a hint, a grant must not fall back to the team's sites.
      expect((await f.sdkConsent(query, f.team.id, [f.site.id, f.other.id], ["reports:read"])).status).toBe(400);
      expect((await f.sdkConsent(query, f.team.id, [f.site.id], ["reports:read"])).status).toBe(400);
    }
    expect(f.db.sqlite.query("SELECT count(*) n FROM integration_grants").get()).toEqual({ n: 0 });
  } finally { f.close(); }
});

test("site creation treats an empty recorded hint like a legacy grant", async () => {
  const f = await fixture();
  try {
    const writable = await f.issueSdk([], true, "new.test");
    f.db.sqlite.query("UPDATE integration_grants SET site_hint='' WHERE team_id=?").run(f.team.id);
    const response = await f.sdk("/sdk/v1/sites", writable.access_token, { method: "POST", body: JSON.stringify({ domain: "new.test", externalRef: "berth:new" }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "domain_outside_grant" });
    expect(f.db.resolveDomain("new.test")).toBeNull();
  } finally { f.close(); }
});

test("editing a hinted grant only allows the site that matches its host domain", async () => {
  const f = await fixture();
  try {
    await f.issueSdk([f.site.id]);
    const grant = f.db.sqlite.query<{ id: string }, [string]>("SELECT id FROM integration_grants WHERE team_id=?").get(f.team.id)!;
    const patch = (siteIds: string[]) => f.request(`/api/teams/${f.team.id}/integrations/${grant.id}`, {
      method: "PATCH", headers: { cookie: f.cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ siteIds }),
    });
    expect((await patch([f.other.id])).status).toBe(400);
    expect((await patch([f.site.id, f.other.id])).status).toBe(400);
    expect((await patch([f.site.id])).status).toBe(200);
    // An alias that names the hint still resolves to the same single site.
    f.db.sqlite.query("UPDATE integration_grants SET site_hint='www.sdk.test' WHERE id=?").run(grant.id);
    expect((await patch([f.site.id])).status).toBe(200);
    expect((await patch([f.other.id])).status).toBe(400);
    // A hint with no matching site yet admits no existing site.
    f.db.sqlite.query("UPDATE integration_grants SET site_hint='new.test' WHERE id=?").run(grant.id);
    expect((await patch([f.site.id])).status).toBe(400);
    expect(JSON.parse(f.db.sqlite.query<{ site_ids: string }, [string]>("SELECT site_ids FROM integration_grants WHERE id=?").get(grant.id)!.site_ids)).toEqual([f.site.id]);
  } finally { f.close(); }
});

test("reconnecting shows the consent page again, so every token is bound to a grant", async () => {
  const f = await fixture();
  try {
    await f.issueSdk([f.site.id]);
    // The fixture's authorize clears remembered consent; a host reconnecting does not.
    const params = new URLSearchParams({
      response_type: "code", client_id: f.sdkClient.client_id, redirect_uri: redirectUri, scope: "reports:read offline_access",
      state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: audience, evumi_site_hint: f.site.domain,
    });
    const response = await f.request("/api/auth/oauth2/authorize?" + params, { headers: { cookie: f.cookie }, redirect: "manual" });
    expect(response.headers.get("location")).toContain("/oauth/consent?");
  } finally {
    f.close();
  }
});

test("a rejected SDK token is logged with its reason and never its value", async () => {
  const f = await fixture();
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    expect((await f.sdk("/sdk/v1/grant", "not-a-token")).status).toBe(401);
  } finally {
    log.mockRestore();
    f.close();
  }
  const entry = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((e) => e?.event === "sdk_auth");
  expect(entry).toMatchObject({ outcome: "rejected", reason: "token_unverified", method: "GET", path: "/api/sdk/v1/grant" });
  expect(lines.join("\n")).not.toContain("not-a-token");
});

test("hosts with sites:write add annotations to granted sites; every grant can list them", async () => {
  const f = await fixture();
  try {
    // One grant per host domain: the second consent adds sites:write; the first token keeps its own scopes.
    const readOnly = await f.issueSdk([f.site.id]);
    const writable = await f.issueSdk([f.site.id], true);
    const gateway = originGatewayPolicy({ secret: "gateway-fixture-secret-".repeat(2), appUrl: origin });
    // Berth reaches these through its own ingress, without the gateway secret.
    const viaGateway = (path: string, token: string, init: RequestInit = {}) => {
      const decision = gateway(new Request(origin + "/api" + path, { ...init, headers: { authorization: "Bearer " + token, "content-type": "application/json" } }));
      if (decision.kind === "reject") throw new Error("SDK annotation request rejected by gateway");
      return f.request("/api" + path, { ...init, headers: decision.headers });
    };
    const path = `/sdk/v1/sites/${f.site.id}/annotations`;
    const add = (token: string, body: unknown, site = f.site.id) =>
      viaGateway(`/sdk/v1/sites/${site}/annotations`, token, { method: "POST", body: JSON.stringify(body) });

    const first = await add(writable.access_token, { text: "Deployment abc123 live", externalRef: "berth:deploy:1" });
    expect(first.status).toBe(201);
    const created = await first.json();
    expect(created).toMatchObject({ text: "Deployment abc123 live", source: "integration" });
    expect(Math.abs(created.timestamp - Date.now())).toBeLessThan(5000);
    const retry = await add(writable.access_token, { text: "Deployment abc123 live", externalRef: "berth:deploy:1" });
    expect(retry.status).toBe(200);
    expect((await retry.json()).id).toBe(created.id);
    const row = f.db.sqlite.query<{ client_id: string; created_by: string | null }, []>("SELECT client_id, created_by FROM annotations").get()!;
    expect(row).toEqual({ client_id: f.sdkClient.client_id, created_by: null });

    const denied = await add(readOnly.access_token, { text: "Nope" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "insufficient_scope" });
    expect((await add(writable.access_token, { text: "Nope" }, f.other.id)).status).toBe(404);
    expect((await add(writable.access_token, { text: "Nope" }, f.foreignSite.id)).status).toBe(404);
    expect((await add(writable.access_token, { text: "" })).status).toBe(400);
    expect((await add(writable.access_token, { text: "x", source: "console" })).status).toBe(400);
    // A session cannot create integration annotations through the SDK.
    expect((await f.request("/api" + path, { method: "POST", headers: { cookie: f.cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) })).status).toBe(403);

    const listed = await viaGateway(path, readOnly.access_token);
    expect(listed.status).toBe(200);
    const list = await listed.json();
    expect(list).toEqual({ hasMore: false, items: [{ id: created.id, timestamp: created.timestamp, text: "Deployment abc123 live", source: "integration", createdAt: created.createdAt, updatedAt: created.updatedAt }] });
    expect((await f.sdk(`/sdk/v1/sites/${f.other.id}/annotations`, readOnly.access_token)).status).toBe(404);
    expect((await f.request("/api" + path, { headers: { cookie: f.cookie } })).status).toBe(200);
    // The console shows who added it.
    const console = await (await f.request(`/api/sites/${f.site.id}/annotations`, { headers: { cookie: f.cookie } })).json();
    expect(console.annotations[0].creator).toEqual({ type: "integration", id: f.sdkClient.client_id, name: "Evumi SDK host" });
  } finally {
    f.close();
  }
});
