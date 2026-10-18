import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { createApp } from "./server";
import type { ServerConfig } from "./types";
import type { IngestQueue } from "@evumi/queue";

async function fixture(options: { trustProxy?: boolean; getPeer?: (request: Request) => string | undefined } = {}) {
  const db = new ControlDatabase(":memory:");
  const origin = "http://localhost:8787";
  const config: ServerConfig = {
    appUrl: origin,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    allowSignup: true,
    trustProxy: options.trustProxy ?? false,
    internalSecret: crypto.randomUUID(),
    port: 8787,
    analyticsPort: 8788,
    analyticsUrl: "http://localhost:8788",
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    dataDir: "/tmp",
    importsDir: "/tmp",
  };
  const app = createApp({
    config,
    db,
    getPeer: options.getPeer,
    queue: {
      enqueue: async () => {},
      health: async () => {},
    } as unknown as IngestQueue,
  });
  const request = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(origin + path, init));
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const password = crypto.randomUUID();
  const signup = await request(
    "/api/auth/sign-up/email",
    json({
      name: "MCP owner",
      email: "mcp@example.test",
      password,
    }),
  );
  expect(signup.status).toBe(200);
  const owner = (await signup.json()).user;
  const cookie = signup.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  const call = (path: string, body?: unknown, method = "POST", headers: Record<string, string> = {}) =>
    request(path, {
      ...json(body),
      method,
      headers: { cookie, origin, "content-type": "application/json", ...headers },
    });
  const team = db.teams(owner.id)[0]!;
  const site = db.createSite(owner.id, team.id, "mcp.test", "UTC");
  const other = db.createSite(owner.id, team.id, "private.test", "UTC");
  const registration = await request(
    "/api/auth/oauth2/register",
    json({
      client_name: "QA Analytics Client",
      redirect_uris: ["http://127.0.0.1:54321/callback"],
      application_type: "native",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  const client = await registration.json();
  expect(client.error).toBeUndefined();
  expect(registration.status).toBeLessThan(300);
  const verifier = "a".repeat(64),
    challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:54321/callback",
    scope: "analytics:read offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: origin + "/api/mcp",
  });
  async function authorize() {
    const response = await request("/api/auth/oauth2/authorize?" + params, {
      headers: { cookie },
      redirect: "manual",
    });
    const target = response.headers.get("location");
    expect(target).toContain("/oauth/consent?");
    return new URL(target!, origin).search.slice(1);
  }
  const token = (body: Record<string, string>) =>
    request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });
  const rpc = (access: string, method: string, args?: unknown) =>
    request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + access,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: args }),
    });
  return {
    db,
    origin,
    request,
    call,
    json,
    authorize,
    token,
    rpc,
    site,
    other,
    client,
    params,
    verifier,
    owner, password,
  };
}
for (const trustProxy of [false, true]) {
  test(`MCP consent limits trusted ${trustProxy ? "proxy" : "socket"} addresses independently and rejects a spoofed rate-limit key`, async () => {
    let peer = trustProxy ? "198.51.100.72" : "198.51.100.71";
    const f = await fixture({ trustProxy, getPeer: () => peer });
    try {
      const query = await f.authorize();
      const body = { oauth_query: query, accept: false };
      const headers = { "x-forwarded-for": "203.0.113.71" };
      for (let i = 0; i < 100; i++)
        expect((await f.call("/api/mcp/consent", body, "POST", headers)).status).toBe(200);
      expect((await f.call("/api/mcp/consent", body, "POST", headers)).status).toBe(400);
      // Neither a valid nor an invalid caller-supplied internal header changes the key.
      for (const spoof of ["192.0.2.71", "not-an-ip"])
        expect((await f.call("/api/mcp/consent", body, "POST", { ...headers, "x-evumi-client-ip": spoof })).status).toBe(400);
      if (trustProxy) headers["x-forwarded-for"] = "203.0.113.72";
      else {
        expect((await f.call("/api/mcp/consent", body, "POST", { "x-forwarded-for": "203.0.113.73" })).status).toBe(400);
        peer = "198.51.100.73";
      }
      expect((await f.call("/api/mcp/consent", body, "POST", headers)).status).toBe(200);
      expect(f.db.sqlite.query("SELECT count(*) n FROM session WHERE ip_address IS NOT NULL").get()).toEqual({ n: 0 });
    } finally { f.db.close(); }
  });
}
test("MCP discovery, OAuth PKCE, consent, selected sites, refresh and revocation work end to end", async () => {
  const f = await fixture();
  try {
    const resource = await (
      await f.request("/.well-known/oauth-protected-resource/api/mcp")
    ).json();
    expect(resource.resource).toBe(f.origin + "/api/mcp");
    const metadata = await (
      await f.request("/.well-known/oauth-authorization-server/api/auth")
    ).json();
    expect(metadata.issuer).toBe(f.origin + "/api/auth");
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(
      (await f.request("/api/mcp", f.json({}))).headers.get("www-authenticate"),
    ).toContain("resource_metadata");
    const query = await f.authorize();
    const info = await (
      await f.call("/api/mcp/consent-context", { oauth_query: query })
    ).json();
    expect(info.clientName).toBe("QA Analytics Client");
    expect(info.sites).toHaveLength(2);
    expect(
      (
        await f.call("/api/mcp/consent-context", {
          oauth_query: query + "&scope=admin",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.call("/api/mcp/consent", {
          oauth_query: query,
          accept: true,
          siteIds: ["forged"],
        })
      ).status,
    ).toBe(400);
    const consent = await (
      await f.call("/api/mcp/consent", {
        oauth_query: query,
        accept: true,
        siteIds: [f.site.id],
      })
    ).json();
    expect(consent.error).toBeUndefined();
    const callback = new URL(consent.url || consent.redirect_uri);
    expect(callback.searchParams.get("state")).toBe("test-state");
    const exchange = {
      grant_type: "authorization_code",
      client_id: f.client.client_id,
      redirect_uri: f.params.get("redirect_uri")!,
      resource: f.origin + "/api/mcp",
      code: callback.searchParams.get("code")!,
      code_verifier: f.verifier,
    };
    const tokens = await (await f.token(exchange)).json();
    expect(tokens.error).toBeUndefined();
    expect(tokens.access_token).toBeString();
    expect(tokens.refresh_token).toBeString();
    expect(
      JSON.stringify(f.db.sqlite.query("SELECT * FROM oauthAccessToken").all()),
    ).not.toContain(tokens.access_token);
    const initialized = await (
      await f.rpc(tokens.access_token, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "QA", version: "1" },
      })
    ).json();
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.serverInfo.name).toBe("evumi");
    const tools = await (await f.rpc(tokens.access_token, "tools/list")).json();
    expect(tools.result.tools).toHaveLength(5);
    const sites = await (
      await f.rpc(tokens.access_token, "tools/call", {
        name: "list_sites",
        arguments: {},
      })
    ).json();
    expect(
      JSON.parse(sites.result.content[0].text).map((s: { id: string }) => s.id),
    ).toEqual([f.site.id]);
    const denied = await (
      await f.rpc(tokens.access_token, "tools/call", {
        name: "list_goals",
        arguments: { siteId: f.other.id },
      })
    ).json();
    expect(denied.result.isError).toBe(true);
    const rotated = await (
      await f.token({
        grant_type: "refresh_token",
        client_id: f.client.client_id,
        refresh_token: tokens.refresh_token,
        resource: f.origin + "/api/mcp",
      })
    ).json();
    expect(rotated.error).toBeUndefined();
    expect((await f.rpc(rotated.access_token, "ping")).status).toBe(200);
    const connections = await (
      await f.call("/api/mcp/connections", undefined, "GET")
    ).json();
    expect(connections.connections[0].siteIds).toEqual([f.site.id]);
    expect(
      (
        await f.call(
          "/api/mcp/connections/" + f.client.client_id,
          undefined,
          "DELETE",
        )
      ).status,
    ).toBe(200);
    expect((await f.rpc(rotated.access_token, "ping")).status).toBe(401);
    expect(
      (
        await f.token({
          grant_type: "refresh_token",
          client_id: f.client.client_id,
          refresh_token: rotated.refresh_token,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request(
          "/api/auth/evumi/verify-mcp",
          f.json({ token: tokens.access_token }),
        )
      ).status,
    ).toBe(404);
  } finally {
    f.db.close();
  }
}, 20000);

test("MCP rejects foreign origins, bad PKCE, session cookies and unapproved grants", async () => {
  const f = await fixture();
  try {
    expect(
      (
        await f.request("/api/mcp", {
          ...f.json({}),
          headers: {
            origin: "https://attacker.test",
            "content-type": "application/json",
          },
        })
      ).status,
    ).toBe(403);
    const preflight = await f.request("/api/mcp", {
      method: "OPTIONS",
      headers: {
        origin: f.origin,
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "Authorization, Content-Type, MCP-Protocol-Version",
      },
    });
    expect(preflight.status).toBe(204);
    expect(
      preflight.headers.get("access-control-allow-credentials"),
    ).toBeNull();
    expect((await f.call("/api/mcp", {})).status).toBe(401);
    const query = await f.authorize();
    const consent = await (
      await f.call("/api/mcp/consent", {
        oauth_query: query,
        accept: true,
        siteIds: [f.site.id],
      })
    ).json();
    const code = new URL(consent.url || consent.redirect_uri).searchParams.get(
      "code",
    )!;
    const bad = await f.token({
      grant_type: "authorization_code",
      client_id: f.client.client_id,
      code,
      code_verifier: "b".repeat(64),
      redirect_uri: f.params.get("redirect_uri")!,
      resource: f.origin + "/api/mcp",
    });
    expect(bad.status).toBe(401);
    expect(
      (
        await f.token({
          grant_type: "client_credentials",
          client_id: f.client.client_id,
        })
      ).status,
    ).toBe(400);
  } finally {
    f.db.close();
  }
}, 20000);

test('OAuth login resumes the signed authorization request and live site permission is rechecked',async()=>{
 const f=await fixture();
 try{
  const login=await f.request('/api/auth/oauth2/authorize?'+f.params,{redirect:'manual'});
  const loginUrl=new URL(login.headers.get('location')!,f.origin);
  expect(loginUrl.pathname).toBe('/login');
  const signed=loginUrl.search.slice(1);
  const response=await f.request('/api/auth/sign-in/email',f.json({email:'mcp@example.test',password:f.password,oauth_query:signed}));
  const next=await response.json();expect(next.redirect).toBe(true);expect(next.url).toContain('/oauth/consent?');
  const query=new URL(next.url,f.origin).search.slice(1);
  const consent=await(await f.call('/api/mcp/consent',{oauth_query:query,accept:true,siteIds:[f.site.id]})).json();
  const tokens=await(await f.token({grant_type:'authorization_code',client_id:f.client.client_id,redirect_uri:f.params.get('redirect_uri')!,resource:f.origin+'/api/mcp',code:new URL(consent.url||consent.redirect_uri).searchParams.get('code')!,code_verifier:f.verifier})).json();
  expect(tokens.error).toBeUndefined();
  f.db.sqlite.query("INSERT INTO user VALUES ('replacement-owner','Replacement','replacement@example.test',1,NULL,0,0)").run();
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,'owner')").run(f.site.teamId,'replacement-owner');
  expect((await f.call('/api/auth/organization/leave',{organizationId:f.site.teamId})).status).toBe(200);
  const sites=await(await f.rpc(tokens.access_token,'tools/call',{name:'list_sites',arguments:{}})).json();
  expect(JSON.parse(sites.result.content[0].text)).toEqual([]);
  const denied=await(await f.rpc(tokens.access_token,'tools/call',{name:'list_goals',arguments:{siteId:f.site.id}})).json();
  expect(denied.result.isError).toBe(true);
 }finally{f.db.close();}
},20000);
