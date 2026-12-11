import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { ControlDatabase, createAnnotation, createBoard, createSegment } from "@evumi/db";
import { createApp } from "./server";
import type { ServerConfig } from "./types";
import type { IngestQueue } from "@evumi/queue";
import { version } from "../../../package.json";
import { totpCode } from "../../../tests/test-fixtures/totp";

let fixtureNumber = 0;
async function fixture(options: { network?: boolean; scopes?: string; trustProxy?: boolean; getPeer?: (request: Request) => string | undefined } = {}) {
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
  const analyticsRequests: { path: string; body: Record<string, any> }[] = [];
  const analyticsServer = options.network ? Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer " + config.internalSecret);
      const body = await request.json();
      analyticsRequests.push({ path: new URL(request.url).pathname, body });
      if(new URL(request.url).pathname === "/stats/query")return Response.json({results:[{dimensions:[],metrics:body.query.metrics.map(()=>12)}],meta:{total_rows:1},query:body.query});
      if (new URL(request.url).pathname === "/current-visitors") return Response.json({ currentVisitors: 3 });
      if (new URL(request.url).pathname === "/properties") return Response.json(["plan"]);
      return Response.json({ visitors: body.end - body.start === 300000 ? 3 : 8, rows: [], hasMore: false });
    },
  }) : undefined;
  if (analyticsServer) config.analyticsUrl = analyticsServer.url.href.replace(/\/$/, "");
  const peer = `192.0.2.${++fixtureNumber}`;
  const app = createApp({
    config,
    db,
    getPeer: options.getPeer ?? (() => peer),
    queue: {
      enqueue: async () => {},
      health: async () => {},
      teamStatus:async()=>({legacy:{pending:0},partitions:[]}),
    } as unknown as IngestQueue,
  });
  if (options.network) app.listen({ hostname: "127.0.0.1", port: 0 });
  const request = (path: string, init: RequestInit = {}) =>
    options.network
      ? fetch(new URL(path, app.server!.url), init)
      : app.handle(new Request(origin + path, init));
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
      ...(options.scopes?{scope:options.scopes}:{}),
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
    scope: options.scopes??"analytics:read offline_access",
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
    stop: async () => { if (options.network) await app.stop(); analyticsServer?.stop(true); },
    analyticsRequests,
    db,
    origin,
    request,
    call,
    json,
    authorize,
    token,
    rpc,
    site,
    team,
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
for (const network of [false, true]) test(`MCP discovery, OAuth PKCE, consent, selected sites, refresh and revocation work end to end (${network ? "HTTP" : "handler"})`, async () => {
  const f = await fixture({ network });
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
    // 0728 clients start directly with discovery/tools; no initialize handshake.
    const modern = (method:string, params:Record<string,unknown> = {}, headers:Record<string,string> = {}) => f.request('/api/mcp', {
      method:'POST', headers:{authorization:'Bearer '+tokens.access_token,'content-type':'application/json',accept:'application/json, text/event-stream',
        'MCP-Protocol-Version':'2026-07-28','Mcp-Method':method,...(method==='tools/call'?{'Mcp-Name':String(params.name)}:{}),...headers},
      body:JSON.stringify({jsonrpc:'2.0',id:2,method,params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}},...params}}),
    });
    const discoverResponse = await modern('server/discover');
    expect(discoverResponse.status).toBe(200);
    expect(discoverResponse.headers.get('mcp-session-id')).toBeNull();
    const discover = await discoverResponse.json();
    expect(discover.error).toBeUndefined();
    expect(discover.result.resultType).toBe('complete');
    const modernTools = await (await modern('tools/list')).json();
    expect(modernTools.result.tools.length).toBeGreaterThan(32);
    const modernSites = await (await modern('tools/call',{name:'list_sites',arguments:{}})).json();
    expect(modernSites.result.resultType).toBe('complete');
    expect(JSON.parse(modernSites.result.content[0].text).map((s:{id:string})=>s.id)).toEqual([f.site.id]);
    expect((await (await modern('tools/call',{name:'list_goals',arguments:{siteId:f.other.id}})).json()).result.isError).toBe(true);
    for (const [params,headers,code] of [
      [{_meta:{}},{},-32602],
      [{},{'Mcp-Method':'tools/list'},-32020],
      [{},{'MCP-Protocol-Version':'2025-11-25'},-32020],
      [{_meta:{'io.modelcontextprotocol/protocolVersion':'2099-01-01','io.modelcontextprotocol/clientCapabilities':{}}},{'MCP-Protocol-Version':'2099-01-01'},-32022],
    ] as [Record<string,unknown>,Record<string,string>,number][]) {
      const rejected = await modern('server/discover',params,headers);
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).error.code).toBe(code);
    }
    const missingName = await modern('tools/call',{name:'list_sites',arguments:{}},{'Mcp-Name':''});
    expect(missingName.status).toBe(400);
    expect((await missingName.json()).error.code).toBe(-32020);
    const preflight = await f.request('/api/mcp',{method:'OPTIONS',headers:{origin:f.origin,'access-control-request-method':'POST','access-control-request-headers':'authorization,content-type,mcp-protocol-version,mcp-method,mcp-name'}});
    expect(preflight.status).toBe(204);
    const initialized = await (
      await f.rpc(tokens.access_token, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "QA", version: "1" },
      })
    ).json();
    expect(initialized.error).toBeUndefined();
    expect(initialized.result.serverInfo.name).toBe("evumi");
    expect(initialized.result.serverInfo.version).toBe(version);
    const oversized = await f.rpc(tokens.access_token, "ping", { padding: "x".repeat(65536) });
    expect(oversized.status).toBe(413);
    const malformed = await f.request("/api/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    const tools = await (await f.rpc(tokens.access_token, "tools/list")).json();
    expect(tools.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(expect.arrayContaining(["get_seo_status", "list_funnels", "list_goals", "list_segments", "list_annotations", "list_sites", "query_funnel", "query_current_visitors", "query_realtime_overview", "query_overview", "query_metrics", "query_sources", "query_pages", "query_goals", "list_report_properties", "query_seo_overview", "query_seo_countries", "query_analytics", "compare_analytics", "list_dimension_values", "get_analytics_capabilities", "create_notification_channel", "send_notification_report"]));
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
    const invoke = async (name: string, args: Record<string, unknown>) =>
      (await (await f.rpc(tokens.access_token, "tools/call", { name, arguments: args })).json()).result;
    const seoStatus = await invoke("get_seo_status", { siteId: f.site.id });
    expect(JSON.parse(seoStatus.content[0].text)).toMatchObject({ connected: false, property: null });
    const seoQuery = { startDate: "2026-10-01", endDate: "2026-10-14", dimension: "country", filters: [{ dimension: "device", operator: "equals", expression: "MOBILE" }] };
    expect((await invoke("query_seo_countries", { siteId: f.site.id, ...seoQuery })).isError).toBe(true);
    for (const name of ["query_current_visitors", "get_seo_status", "query_seo_countries"])
      expect((await invoke(name, { siteId: f.other.id, ...(name === "query_seo_countries" ? seoQuery : {}) })).isError).toBe(true);
    const toolNames = tools.result.tools.map((tool: {name: string}) => tool.name);
    for (const removed of ["query_report", "query_realtime", "query_seo"]) expect(toolNames).not.toContain(removed);
    expect(modernTools.result.tools.map((tool: {name: string}) => tool.name).sort()).toEqual([...toolNames].sort());
    const overviewTool = tools.result.tools.find((tool: {name: string}) => tool.name === "query_overview");
    expect(overviewTool.inputSchema.properties.report).toBeUndefined();
    expect(overviewTool.inputSchema.properties.dimension).toBeUndefined();
    if (network) {
      expect(f.analyticsRequests).toHaveLength(0);
      const range = { siteId: f.site.id, start: 1791936000000, end: 1792022400000 };
      const filters = [{ dimension: "country", operator: "is", values: ["CN"] }];
      const overview = await invoke("query_overview", { ...range, interval: "hour", includeImported: false, filters, teamId: "forged", goalDefinitions: [{ id: "forged" }] });
      expect(overview.isError).toBeUndefined();
      expect(f.analyticsRequests).toHaveLength(1);
      expect(f.analyticsRequests.at(-1)).toMatchObject({ path: "/overview-card", body: { ...range, teamId: f.site.teamId, timezone: "UTC", interval: "hour", includeImported: false, filters } });
      expect(f.analyticsRequests.at(-1)!.body.goalDefinitions).toBeUndefined();
      const cases: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
        ["query_metrics", { interval: "hour", includeImported: false, filters, report: "breakdown", dimension: "source" }, "/overview-totals", { interval: "hour", includeImported: false, filters }],
        ["query_sessions_details", { sort: "startedAt", limit: 10, offset: 20 }, "/details", { options: {kind: "sessions", sort: "startedAt", limit: 10, offset: 20} }],
        ["query_session_timeline", { sessionId: "session-1" }, "/session-timeline", {sessionId: "session-1"}],
        ["query_explore", {journey: { direction: "forward", path: [{ kind: "page", value: "/" }] }}, "/explore", {}],
        ["query_bots", {search: "Googlebot", offset: 1, limit: 1}, "/bots", {search: "Googlebot", offset: 1, limit: 1}],
        ["query_sources", {limit: 3, filters, dimension: "page", report: "overview"}, "/breakdown", {dimension: "source", limit: 3, filters}],
        ["query_pages", {sort: "bounceRate", direction: "asc", offset: 10}, "/breakdown", {dimension: "page", sort: "bounceRate", direction: "asc", offset: 10}],
        ["query_property_values", {property: "plan"}, "/breakdown", {dimension: "prop:plan"}],
        ["query_goals", {}, "/goals", {}],
        ["list_report_properties", {}, "/properties", {}],
        ["query_web_vitals", { interval: "day", filters, dimension: "city" }, "/web-vitals", { interval: "day", filters }],
        ["query_errors", { filters, release: "1.2.0", interval: "day", sort: "lastSeen", report: "breakdown" }, "/errors", { filters, options: { sort: "lastSeen", direction: "desc", limit: 25, offset: 0, search: "", release: "1.2.0", origin: "" } }],
        ["query_error_issue", { fingerprint: "0123456789abcdef", filters }, "/errors/issue", { filters, fingerprint: "0123456789abcdef" }],
      ];
      for (const [name, args, path, body] of cases) {
        const count = f.analyticsRequests.length;
        expect((await invoke(name, { ...range, ...args })).isError, name).toBeUndefined();
        expect(f.analyticsRequests).toHaveLength(count + 1);
        expect(f.analyticsRequests.at(-1)).toMatchObject({path, body: {siteId:f.site.id, teamId:f.site.teamId, ...body}});
      }
      // Each ranking tool fixes its dimension and runs one bounded query with validated options.
      const beforeVitals = f.analyticsRequests.length;
      expect((await invoke("query_web_vitals_pages", { ...range, metric: "INP", dimension: "city" })).isError).toBeUndefined();
      expect(f.analyticsRequests.slice(beforeVitals).map(request => request.path)).toEqual(["/web-vitals/breakdown"]);
      expect(f.analyticsRequests.at(-1)!.body).toMatchObject({ siteId: f.site.id, teamId: f.site.teamId, options: { dimension: "page", metric: "INP", sort: "p75", direction: "desc", limit: 25, offset: 0, search: "" } });
      for (const name of ["query_web_vitals_devices", "query_web_vitals_browsers", "query_web_vitals_countries"]) expect(toolNames).toContain(name);
      expect((await invoke("query_web_vitals_pages", { ...range, metric: "FID" })).isError).toBe(true);
      expect((await invoke("query_error_issue", { ...range, fingerprint: "0000000000000000" })).isError).toBe(true);
      expect((await invoke("query_error_issue", { ...range, fingerprint: "x'; DROP" })).isError).toBe(true);
      expect((await invoke("query_errors", { siteId: f.other.id, start: range.start, end: range.end })).isError).toBe(true);
      expect((await invoke("query_web_vitals", { siteId: f.other.id, start: range.start, end: range.end })).isError).toBe(true);
      expect((await invoke("query_web_vitals_countries", { siteId: f.other.id, start: range.start, end: range.end })).isError).toBe(true);
      expect(f.analyticsRequests).toHaveLength(beforeVitals + 1);
      const funnel = f.db.saveFunnel(f.owner.id, f.site.id, { name: "Signup", definition: { mode: "sequential", counting: "sessions", windowMinutes: 0, steps: ["Start", "Done"].map(value => ({ name: value, kind: "event", value, match: "exact" })) } });
      expect((await invoke("query_funnel", { ...range, funnelId: funnel.id, filters })).isError).toBeUndefined();
      expect(f.analyticsRequests.at(-1)).toMatchObject({ path: "/funnel", body: { definition: funnel.definition, filters, includeImported: false } });
      // Saved segments: listed read-only and expanded by the app before analytics.
      const segmentFilters = [{ dimension: "page", operator: "contains", values: ["/docs"] }];
      const segment = createSegment(f.db, f.owner.id, f.site.id, { name: "Docs readers", filters: segmentFilters });
      expect(JSON.parse((await invoke("list_segments", { siteId: f.site.id })).content[0].text)).toEqual([{ id: segment.id, name: "Docs readers", type: "personal", filters: segmentFilters, updatedAt: segment.updatedAt }]);
      expect((await invoke("list_segments", { siteId: f.other.id })).isError).toBe(true);
      // Annotations: read-only, newest first, local time in the site timezone; no analytics query.
      const before = f.analyticsRequests.length;
      const release = createAnnotation(f.db, { kind: "user", userId: f.owner.id }, f.site.id, { text: "Release 3.0", timestamp: Date.UTC(2026, 0, 2, 3, 4) });
      createAnnotation(f.db, { kind: "user", userId: f.owner.id }, f.site.id, { text: "Older", timestamp: Date.UTC(2025, 0, 1) });
      const listed = JSON.parse((await invoke("list_annotations", { siteId: f.site.id, start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 0, 3) })).content[0].text);
      expect(listed).toEqual({ timezone: f.site.timezone, hasMore: false, annotations: [{ id: release.id, timestamp: release.timestamp, localTime: new Intl.DateTimeFormat("sv-SE", { timeZone: f.site.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(release.timestamp), text: "Release 3.0", source: "console", createdBy: expect.any(String) }] });
      expect(JSON.parse((await invoke("list_annotations", { siteId: f.site.id })).content[0].text).annotations).toHaveLength(2);
      expect((await invoke("list_annotations", { siteId: f.other.id })).isError).toBe(true);
      // Boards: layouts only, and of a board only the widgets of sites this connection was granted.
      const board = createBoard(f.db, f.owner.id, f.site.teamId, { name: "Growth", visibility: "team", definition: { widgets: [
        { id: "a", kind: "metric", w: 3, h: "s", siteId: f.site.id, metric: "visitors" },
        { id: "b", kind: "metric", w: 3, h: "s", siteId: f.other.id, metric: "visitors" },
        { id: "n", kind: "note", w: 6, h: "s", text: "Launch week" },
      ] } });
      expect(JSON.parse((await invoke("list_boards", {})).content[0].text)).toEqual([{ id: board.id, teamId: f.site.teamId, name: "Growth", visibility: "team", widgetCount: 3, updatedAt: board.updatedAt }]);
      const readBoard = JSON.parse((await invoke("get_board", { boardId: board.id })).content[0].text);
      expect(readBoard).toMatchObject({ id: board.id, name: "Growth", visibility: "team", range: { period: "28d" }, omittedWidgets: 1 });
      expect(readBoard.widgets.map((widget: { id: string }) => widget.id)).toEqual(["a", "n"]);
      expect(JSON.stringify(readBoard)).not.toContain(f.other.id);
      expect((await invoke("get_board", { boardId: "missing" })).isError).toBe(true);
      expect(f.analyticsRequests).toHaveLength(before);
      expect((await invoke("query_overview", { ...range, filters: [...filters, { dimension: "segment", operator: "is", values: [segment.id] }] })).isError).toBeUndefined();
      expect(f.analyticsRequests.at(-1)).toMatchObject({ path: "/overview-card", body: { filters: [...filters, ...segmentFilters] } });
      expect((await invoke("query_overview", { ...range, filters: [{ dimension: "segment", operator: "is", values: ["unknown"] }] })).isError).toBe(true);
      const count = f.analyticsRequests.length;
      for (const [name, args] of [
        ["query_session_timeline", {}], ["query_explore", {}],
        ["query_overview", { filters: [{ dimension: "country", operator: "is", values: [] }] }],
        ["query_overview", { filters: [{ dimension: "country", operator: "sql", values: ["CN"] }] }],
        ["query_overview", { end: range.start - 1 }], ["query_overview", { end: range.start + 367 * 86400000 }],
        ["query_metrics", { end: range.start - 1 }], ["query_metrics", { end: range.start + 367 * 86400000 }],
        ["query_metrics", { filters: [{ dimension: "country", operator: "is", values: [] }] }],
        ["query_pages", {limit:101}], ["query_sources", {offset:-1}], ["query_property_values", {}],
        ["query_funnel", {siteId:f.other.id,funnelId:funnel.id}],
        ...["query_overview","query_metrics","query_goals","query_sources","query_pages","query_countries","query_devices","query_sessions_details","list_report_properties","query_bots"].map(name=>[name,{siteId:f.other.id}]),
      ] as [string, Record<string,unknown>][]) expect((await invoke(name, { ...range, ...args })).isError, name).toBe(true);
      expect(f.analyticsRequests).toHaveLength(count);
      const current = JSON.parse((await invoke("query_current_visitors", {siteId:f.site.id,filters})).content[0].text);
      expect(current.currentVisitors).toBe(3);
      expect(current.end-current.start).toBe(300000);
      expect(f.analyticsRequests).toHaveLength(count+1);
      expect(f.analyticsRequests.at(-1)).toMatchObject({path:"/current-visitors",body:{siteId:f.site.id,filters,includeImported:false,start:current.start,end:current.end}});
      const live = JSON.parse((await invoke("query_realtime_overview", {siteId:f.site.id,filters,windowMinutes:30})).content[0].text);
      expect(live.visitors).toBe(8);
      expect(live.end-live.start).toBe(1800000);
      expect(live.activity).toBeUndefined();
      expect(f.analyticsRequests).toHaveLength(count+2);
      expect(f.analyticsRequests.at(-1)).toMatchObject({path:"/overview-card",body:{includeImported:false,interval:"minute",filters}});
      // Dedicated tool behavior is shared by both supported MCP transports.
      for (const [name, args] of [
        ["list_sites", {}], ["list_goals", {siteId:f.site.id}], ["list_funnels", {siteId:f.site.id}],
        ["get_seo_status", {siteId:f.site.id}], ["query_funnel", {...range,funnelId:funnel.id,filters}],
        ["query_current_visitors", {siteId:f.site.id,filters}], ["query_realtime_overview", {siteId:f.site.id,windowMinutes:5}],
        ["query_overview", {...range,filters}], ["query_realtime_activity", {...range,limit:3}],
        ...cases.map(([name,args])=>[name,{...range,...args}]),
      ] as [string,Record<string,unknown>][]) {
        const response = await modern("tools/call", {name,arguments:args});
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.error).toBeUndefined();
        expect(body.result.resultType).toBe("complete");
        expect(body.result.isError, `${name}: ${JSON.stringify(body.result.content)}`).toBeUndefined();
        expect(()=>JSON.parse(body.result.content[0].text)).not.toThrow();
      }
      const modernSeo = await (await modern("tools/call", {name:"query_seo_countries",arguments:{siteId:f.site.id,...seoQuery}})).json();
      expect(modernSeo.result).toMatchObject({resultType:"complete",isError:true});
      expect(modernSeo.result.content[0].text).toContain("Search Console");
    }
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
    expect((await modern("tools/list")).status).toBe(401);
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
    await f.stop();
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
  f.db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('replacement-owner','Replacement','replacement@example.test',1,NULL,0,0)").run();
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,'owner')").run(f.site.teamId,'replacement-owner');
  expect((await f.call('/api/auth/organization/leave',{organizationId:f.site.teamId})).status).toBe(200);
  const sites=await(await f.rpc(tokens.access_token,'tools/call',{name:'list_sites',arguments:{}})).json();
  expect(JSON.parse(sites.result.content[0].text)).toEqual([]);
  const denied=await(await f.rpc(tokens.access_token,'tools/call',{name:'list_goals',arguments:{siteId:f.site.id}})).json();
  expect(denied.result.isError).toBe(true);
 }finally{f.db.close();}
},20000);

test('OAuth login with two-factor authentication resumes authorization only after the second factor',async()=>{
 const f=await fixture();
 try{
  const cookies=(response:Response,jar:Map<string,string>)=>{for(const c of response.headers.getSetCookie()){const [pair]=c.split(';'),i=pair!.indexOf('='),name=pair!.slice(0,i),value=pair!.slice(i+1);if(!value||/max-age=0\b/i.test(c))jar.delete(name);else jar.set(name,value);}return response;};
  const send=(path:string,body:unknown,jar:Map<string,string>)=>f.request(path,{method:'POST',headers:{origin:f.origin,'content-type':'application/json',cookie:[...jar].map(([k,v])=>k+'='+v).join('; ')},body:JSON.stringify(body)}).then(r=>cookies(r,jar));
  const owner=new Map<string,string>();
  await send('/api/auth/sign-in/email',{email:'mcp@example.test',password:f.password},owner);
  const enabled=await(await send('/api/auth/two-factor/enable',{password:f.password},owner)).json();
  expect((await send('/api/auth/two-factor/verify-totp',{code:totpCode(enabled.totpURI)},owner)).status).toBe(200);
  const login=await f.request('/api/auth/oauth2/authorize?'+f.params,{redirect:'manual'});
  const signed=new URL(login.headers.get('location')!,f.origin).search.slice(1);
  const browser=new Map<string,string>();
  const first=await send('/api/auth/sign-in/email',{email:'mcp@example.test',password:f.password,oauth_query:signed},browser);
  expect(await first.json()).toEqual({twoFactorRedirect:true,twoFactorMethods:['totp']});
  expect([...browser.keys()].some(name=>name.endsWith('session_token'))).toBe(false);
  // Neither the consent page API nor the SDK/MCP consent endpoints accept the pending challenge.
  expect((await send('/api/mcp/consent',{oauth_query:signed,accept:true,siteIds:[f.site.id]},browser)).status).toBe(401);
  expect((await send('/api/auth/oauth2/consent',{accept:true,oauth_query:signed},browser)).status).toBe(401);
  expect(f.db.sqlite.query('SELECT count(*) AS n FROM "oauthConsent"').get()).toEqual({n:0});
  // Each 30-second step signs in once; the enrollment used the current one.
  const second=await send('/api/auth/two-factor/verify-totp',{code:totpCode(enabled.totpURI,Date.now()+30_000),oauth_query:signed},browser);
  const next=await second.json();expect(next.redirect).toBe(true);expect(next.url).toContain('/oauth/consent?');
  const query=new URL(next.url,f.origin).search.slice(1);
  const consent=await(await send('/api/mcp/consent',{oauth_query:query,accept:true,siteIds:[f.site.id]},browser)).json();
  expect(new URL(consent.url||consent.redirect_uri).searchParams.get('code')).toBeString();
 }finally{f.db.close();}
},20000);

for(const modern of [false,true])test(`MCP notification setup and web round trips with explicit grants (${modern?'0728':'legacy'})`,async()=>{
  const oldKey=process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY=Buffer.alloc(32,7).toString("base64");
  const f=await fixture({network:true,scopes:"analytics:read notifications:read notifications:write notifications:send notifications:credentials:write offline_access"});
  try{
    const query=await f.authorize();
    const missing=await f.call("/api/mcp/consent",{oauth_query:query,accept:true,siteIds:[f.site.id]});
    expect(missing.status).toBe(400);
    const consent=await(await f.call("/api/mcp/consent",{oauth_query:query,accept:true,siteIds:[f.site.id],teams:[{teamId:f.team.id,channelIds:"*"}]})).json();
    const code=new URL(consent.url||consent.redirect_uri).searchParams.get("code")!;
    const tokens=await(await f.token({grant_type:"authorization_code",client_id:f.client.client_id,redirect_uri:f.params.get("redirect_uri")!,resource:f.origin+"/api/mcp",code,code_verifier:f.verifier})).json();
    expect(tokens.access_token).toBeString();
    const invoke=async(name:string,args:Record<string,unknown>)=>{
      const response=modern?await f.request('/api/mcp',{method:'POST',headers:{authorization:'Bearer '+tokens.access_token,'content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':'2026-07-28','Mcp-Method':'tools/call','Mcp-Name':name},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args,_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}}})}):await f.rpc(tokens.access_token,'tools/call',{name,arguments:args});
      const value=await response.json();return value.result;
    };
    const read=async(name:string,args:Record<string,unknown>)=>{const result=await invoke(name,args);if(result?.isError)throw new Error(name+': '+result.content?.[0]?.text);return JSON.parse(result.content[0].text);};
    expect((await read('list_notification_providers',{teamId:f.team.id})).map((p:any)=>p.id)).toEqual(['telegram','feishu','bark','webhook','honk','email','slack','discord']);
    expect((await read('query_analytics',{siteId:f.site.id,metrics:['visitors'],date_range:'day'})).results[0].metrics).toEqual([12]);
    expect((await invoke('query_analytics',{siteId:f.other.id,metrics:['visitors'],date_range:'day'})).isError).toBe(true);
    const providers=[
      {provider:'telegram',parameters:{token:'123:test_secret',chatId:'-1'}},
      {provider:'feishu',parameters:{url:'https://open.feishu.cn/open-apis/bot/v2/hook/test-secret',signingSecret:'test_secret'}},
      {provider:'bark',parameters:{deviceKey:'test_secret',group:'QA'}},
      {provider:'webhook',parameters:{url:'https://example.test/test-secret',signingSecret:'whsec_'+Buffer.alloc(32,7).toString('base64')}},
    ];
    for(const provider of providers){
      const args={teamId:f.team.id,name:provider.provider,siteIds:[f.site.id],status:'active',idempotencyKey:provider.provider,...provider};
      const channel=await read('create_notification_channel',args);
      expect((await read('create_notification_channel',args)).id).toBe(channel.id);
      expect(JSON.stringify(channel)).not.toContain('test_secret');expect(JSON.stringify(channel)).not.toContain('test-secret');
      expect((await invoke('create_notification_channel',{...args,name:'conflict'})).isError).toBe(true);
      const web=await(await f.call(`/api/teams/${f.team.id}/notifications/channels/${channel.id}`,undefined,'GET')).json();
      expect(web.id).toBe(channel.id);
      expect((await f.call(`/api/teams/${f.team.id}/notifications/channels/${channel.id}`,{version:1,name:'Web edit'},'PATCH')).status).toBe(200);
      expect((await read('get_notification_channel',{teamId:f.team.id,id:channel.id})).name).toBe('Web edit');
      expect((await invoke('update_notification_channel',{teamId:f.team.id,id:channel.id,version:1,name:'stale'})).isError).toBe(true);
      const secretPatch=provider.provider==='telegram'?{token:'456:rotated_secret'}:provider.provider==='feishu'?{signingSecret:'rotated_secret'}:provider.provider==='bark'?{deviceKey:'rotated_secret'}:{bearerToken:'rotated_secret'};
      const rotated=await read('rotate_notification_credential',{teamId:f.team.id,id:channel.credentialId,version:1,parameters:secretPatch});expect(rotated.version).toBe(2);
      const rule=await read('create_notification_rule',{teamId:f.team.id,idempotencyKey:'rule-'+channel.id,name:'Daily summary',config:{kind:'daily',siteIds:[f.site.id],channelIds:[channel.id]}});
      const anomaly=await read('create_notification_rule',{teamId:f.team.id,idempotencyKey:'anomaly-'+channel.id,name:'Traffic anomaly',config:{kind:'anomaly',siteIds:[f.site.id],channelIds:[channel.id],anomalyGranularity:'day',anomalyDirection:'drop',anomalySensitivity:'high',recovery:true}});
      expect(anomaly.config).toMatchObject({kind:'anomaly',metric:'visitors',anomalyGranularity:'day',anomalyDirection:'drop',anomalySensitivity:'high',consecutive:1});
      expect((await read('get_notification_rule',{teamId:f.team.id,id:anomaly.id})).config.kind).toBe('anomaly');
      expect((await read('list_notification_rules',{teamId:f.team.id})).rows.some((r:any)=>r.id===anomaly.id)).toBe(true);
      const tuned=await read('update_notification_rule',{teamId:f.team.id,id:anomaly.id,version:anomaly.version,config:{...anomaly.config,anomalySensitivity:'low'}});expect(tuned.config.anomalySensitivity).toBe('low');
      expect((await invoke('create_notification_rule',{teamId:f.team.id,idempotencyKey:'anomaly-other-'+channel.id,name:'Other site',config:{kind:'anomaly',siteIds:[f.other.id],channelIds:[channel.id]}})).isError).toBe(true);
      expect((await invoke('create_notification_rule',{teamId:f.team.id,idempotencyKey:'anomaly-bad-'+channel.id,name:'Bad',config:{kind:'anomaly',siteIds:[f.site.id],channelIds:[channel.id],anomalySensitivity:'extreme'}})).isError).toBe(true);
      const preview=await read('preview_notification',{teamId:f.team.id,ruleId:rule.id});expect(preview.message.text).toContain('12');
      // This fixture never starts a provider worker. Tests exercise durable intent, not a live external send.
      const sent=await read('send_notification_report',{teamId:f.team.id,previewId:preview.id,idempotencyKey:'send-'+rule.id});expect(sent.status).toBe('queued');
      const history=await read('get_notification_delivery',{teamId:f.team.id,id:sent.deliveryIds[0]});expect(history.status).toBe('queued');expect(history.payload.data.sites[0].siteId).toBe(f.site.id);
    }
    const agents=await(await f.call(`/api/teams/${f.team.id}/mcp/grants?limit=1&sort=name`,undefined,'GET')).json();expect(agents.total).toBe(1);expect(agents.rows[0].sites[0].id).toBe(f.site.id);
    expect((await f.call(`/api/teams/${f.team.id}/mcp/grants/${agents.rows[0].id}`,undefined,'DELETE')).status).toBe(200);
    expect((await invoke('list_notification_channels',{teamId:f.team.id})).isError).toBe(true);
  }finally{await f.stop();f.db.close();if(oldKey===undefined)delete process.env.TOKEN_ENCRYPTION_KEY;else process.env.TOKEN_ENCRYPTION_KEY=oldKey;}
});
