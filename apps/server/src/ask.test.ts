import { afterEach, expect, test } from "bun:test";
import { ControlDatabase, setTeamAiEnabled } from "@evumi/db";
import type { AiConfig } from "@evumi/shared/ai";
import type { IngestQueue } from "@evumi/queue";
import { createApp } from "./server";
import type { ServerConfig } from "./types";
import { anthropicTurn, openAiTurn, startFakeProvider, type FakeScript } from "./services/ai/fake-provider";
import { createAiProvider } from "./services/ai/provider";

const origin = "http://localhost:8787";
const cleanups: (() => void | Promise<void>)[] = [];
let fixtures = 0;
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(
  options: {
    script?: FakeScript;
    provider?: AiConfig["provider"];
    configure?: boolean;
    enable?: boolean;
    daily?: number;
    maxToolCalls?: number;
    analyticsHandler?: (path: string, body: any) => Response | Promise<Response>;
  } = {},
) {
  const db = new ControlDatabase(":memory:");
  const analyticsRequests: { path: string; body: any }[] = [];
  const analytics = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      analyticsRequests.push({ path, body });
      if (options.analyticsHandler) return options.analyticsHandler(path, body);
      if (path === "/errors/issue") {
        return Response.json({
          trendBuckets: 24,
          issue: { fingerprint: "0123456789abcdef", type: "TypeError", message: "boom", origin: "own", release: "1.0", occurrences: 4, visitors: 2, firstSeen: 1, lastSeen: 2, trend: [] },
          frames: ["at app.js:10"],
          breakdowns: { page: [{ name: "/checkout", occurrences: 4, visitors: 2 }], browser: [], os: [], release: [], device: [] },
          recent: [{ at: 1700000000000, sessionId: "secret-session-id-999", pathname: "/checkout", browser: "Chrome", os: "macOS", device: "Desktop", release: "1.0", source: "app.js", message: "boom" }],
        });
      }
      return Response.json({
        results: [
          { dimensions: ["/pricing"], metrics: [12] },
          { dimensions: ["/"], metrics: [30] },
        ],
        meta: { total_rows: 2 },
        query: body.query,
      });
    },
  });
  const fake = startFakeProvider(options.script ?? (() => new Response("unscripted", { status: 500 })));
  cleanups.push(() => {
    fake.stop();
    analytics.stop(true);
    db.close();
  });
  const kind = options.provider ?? "anthropic";
  const aiConfig: AiConfig = {
    provider: kind,
    apiKey: "k",
    model: "m",
    baseUrl: kind === "anthropic" ? fake.url : `${fake.url}/v1`,
    maxToolCalls: options.maxToolCalls ?? 4,
    userDailyRequests: options.daily ?? 100,
    timeoutMs: 20000,
  };
  const config: ServerConfig = {
    appUrl: origin,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    allowSignup: true,
    trustProxy: false,
    internalSecret: crypto.randomUUID(),
    port: 8787,
    analyticsPort: 8788,
    analyticsUrl: analytics.url.href.replace(/\/$/, ""),
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    dataDir: "/tmp",
    importsDir: "/tmp",
  };
  let peer = `198.51.100.${100 + ++fixtures}`;
  const app = createApp({
    config,
    db,
    getPeer: () => peer,
    queue: { enqueue: async () => {}, health: async () => {}, teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }) } as unknown as IngestQueue,
    ai: options.configure === false ? null : { config: aiConfig, provider: createAiProvider(aiConfig) },
  });
  const request = (path: string, init: RequestInit = {}) => app.handle(new Request(origin + path, init));
  const signUp = async (name: string) => {
    peer = `203.0.113.${(++fixtures % 250) + 1}`;
    const response = await request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name, email: `${name}@example.test`, password: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    return {
      id: (await response.json()).user.id as string,
      cookie: response.headers.getSetCookie().map((v) => v.split(";")[0]).join("; "),
    };
  };
  const owner = await signUp("owner");
  const team = db.teams(owner.id)[0]!;
  const site = db.createSite(owner.id, team.id, "ask.test", "UTC");
  const other = db.createSite(owner.id, team.id, "private.test", "UTC");
  if (options.enable !== false) setTeamAiEnabled(db, owner.id, team.id, true);
  const ask = (who: { cookie: string } | null, body: unknown, siteId = site.id, headers: Record<string, string> = {}) =>
    request(`/api/sites/${siteId}/ask`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...(who ? { cookie: who.cookie } : {}), ...headers },
      body: JSON.stringify(body),
    });
  const context = { start: Date.parse("2026-12-01T00:00:00Z"), end: Date.parse("2026-12-08T00:00:00Z"), label: "Last 7 days" };
  const question = (text = "top pages?", ctx: Record<string, unknown> = context) => ({ messages: [{ role: "user", content: text }], context: ctx });
  return { db, owner, team, site, other, fake, analyticsRequests, signUp, request, ask, question, context };
}

async function events(response: Response) {
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return (await response.text())
    .split("\n\n")
    .filter((block) => block.trim() && !block.trim().startsWith(":"))
    .map((block) => JSON.parse(block.split("\n").find((l) => l.startsWith("data: "))!.slice(6))) as any[];
}

const toolTurn = (input: unknown, name = "query_analytics") => anthropicTurn({ tools: [{ id: "toolu_1", name, input }] });

test("curated single-site toolset runs in-process, translates dashboard filters, and strips siteId and excluded tools", async () => {
  const f = await fixture({
    script: (_r, turn) =>
      turn === 0
        ? toolTurn({
            siteId: "some-other-site",
            metrics: ["visitors"],
            dimensions: ["event:page"],
            date_range: "dashboard",
            use_dashboard_filters: true,
          })
        : anthropicTurn({ text: "Pricing had 12 visitors, 2026-12-01 to 2026-12-07." }),
  });
  const ctxWithFilters = {
    ...f.context,
    filters: [
      { dimension: "referrer", operator: "contains", values: ["news.ycombinator.com"] },
      { dimension: "browser_version", operator: "is", values: ["131"] },
    ],
  };
  const response = await f.ask(f.owner, f.question("top pages?", ctxWithFilters));
  expect(response.status).toBe(200);
  const out = await events(response);
  expect(out.map((e) => e.type).filter((t) => t !== "text")).toEqual(["tool_call", "tool_result", "done"]);
  expect(out[0]).toMatchObject({ type: "tool_call", name: "query_analytics" });
  expect(out[1]).toMatchObject({ type: "tool_result", ok: true, view: { table: { columns: ["event:page", "visitors"], total: 2 } } });
  expect(out.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Pricing had 12 visitors, 2026-12-01 to 2026-12-07.");
  expect(out.at(-1)).toEqual({ type: "done", toolCalls: 1 });

  // Query ran for authorized site only, with translated dashboard filters (including referrer & browser_version).
  expect(f.analyticsRequests).toHaveLength(1);
  expect(f.analyticsRequests[0]!.body).toMatchObject({ siteId: f.site.id, teamId: f.site.teamId });
  expect(f.analyticsRequests[0]!.body.query.filters).toEqual([
    ["contains", "visit:referrer", ["news.ycombinator.com"]],
    ["is", "visit:browser_version", ["131"]],
  ]);

  // Curated toolset is small (12-14 tools), excludes per-visit/SEO-when-unconnected/MCP-dump tools, and hides siteId.
  const first = f.fake.requests[0]!.body;
  const names: string[] = first.tools.map((t: any) => t.name);
  expect(names.length).toBeGreaterThanOrEqual(12);
  expect(names.length).toBeLessThanOrEqual(14);
  expect(names).toContain("query_analytics");
  expect(names).toContain("get_site_overview");
  expect(names).toContain("get_site_metadata");
  expect(names).not.toContain("resolve_dates");
  expect(names).not.toContain("query_seo");
  for (const hidden of ["list_sites", "list_boards", "get_board", "query_sessions_details", "query_session_timeline", "query_realtime_activity", "query_error_issue", "notification"]) {
    expect(names.some((n) => n.includes(hidden))).toBe(false);
  }
  for (const tool of first.tools) {
    expect(JSON.stringify(tool.input_schema.properties ?? {})).not.toContain("siteId");
  }
  expect(first.messages[0].content[0].text).toContain("ask.test");
  expect(first.messages[0].content[0].text).toContain('Dashboard period "Last 7 days": 2026-12-01 to 2026-12-07 inclusive');
});

test("query_errors detail projection strips per-visit recent occurrences and sessionId", async () => {
  const f = await fixture({
    script: (_r, turn) =>
      turn === 0
        ? toolTurn({ fingerprint: "0123456789abcdef", date_range: "dashboard" }, "query_errors")
        : anthropicTurn({ text: "TypeError occurred 4 times on /checkout." }),
  });
  const response = await f.ask(f.owner, f.question("error details?"));
  expect(response.status).toBe(200);
  const out = await events(response);
  expect(out.at(-1)).toMatchObject({ type: "done", toolCalls: 1 });
  const toolResultText: string = f.fake.requests[1]!.body.messages.at(-1).content[0].content;
  expect(toolResultText).toContain("at app.js:10");
  expect(toolResultText).toContain("/checkout");
  expect(toolResultText).not.toContain("secret-session-id-999");
  expect(toolResultText).not.toContain('"recent"');
});

test("the openai-compatible provider works through the same endpoint", async () => {
  const f = await fixture({
    provider: "openai-compatible",
    script: (_r, turn) =>
      turn === 0
        ? openAiTurn({ tools: [{ id: "c1", name: "get_site_metadata", args: '{"include":["goals","segments"]}' }] })
        : openAiTurn({ text: "No goals configured." }),
  });
  const out = await events(await f.ask(f.owner, f.question()));
  expect(out.find((e) => e.type === "tool_result")).toMatchObject({ ok: true });
  expect(out.at(-1)).toMatchObject({ type: "done", toolCalls: 1 });
  const result = f.fake.requests[1]!.body.messages.at(-1).content;
  expect(result).toContain('"goals":[]');
});

test("a tool error reaches the model as bounded text", async () => {
  const f = await fixture({
    script: (_r, turn) =>
      turn === 0
        ? anthropicTurn({
            tools: [
              { id: "a", name: "query_analytics", input: { metrics: ["nope"], date_range: "7d" } },
              { id: "b", name: "no_such_tool", input: {} },
            ],
          })
        : anthropicTurn({ text: "Could not run it." }),
  });
  const out = await events(await f.ask(f.owner, f.question()));
  expect(out.filter((e) => e.type === "tool_result").map((e) => e.ok)).toEqual([false, false]);
  const results = f.fake.requests[1]!.body.messages.at(-1).content;
  expect(results[0].is_error).toBe(true);
  expect(results[1].content).toContain("Unknown tool");
  expect(f.analyticsRequests).toHaveLength(0);
});

test("authorization: not configured, team setting off, guests, locked members, strangers, no session and API keys are refused", async () => {
  const off = await fixture({ enable: false });
  const refused = await off.ask(off.owner, off.question());
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "ai_disabled" });
  expect(off.fake.requests).toHaveLength(0);
  expect(await (await off.request(`/api/sites/${off.site.id}/ask`, { headers: { cookie: off.owner.cookie } })).json()).toMatchObject({
    configured: true,
    teamEnabled: false,
    canManage: true,
  });

  const none = await fixture({ configure: false });
  const unconfigured = await none.ask(none.owner, none.question());
  expect(unconfigured.status).toBe(503);
  expect(await unconfigured.json()).toMatchObject({ code: "ai_not_configured" });

  const f = await fixture({ script: () => anthropicTurn({ text: "ok" }) });
  expect((await f.ask(null, f.question())).status).toBe(401);
  expect((await f.ask(null, f.question(), f.site.id, { authorization: "Bearer evk_not_a_session" })).status).toBe(401);
  const guest = await f.signUp("guest");
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'guest',1)").run(f.team.id, guest.id);
  expect((await f.ask(guest, f.question())).status).toBe(404);
  const stranger = await f.signUp("stranger");
  expect((await f.ask(stranger, f.question())).status).toBe(404);
  f.db.sqlite.query("INSERT INTO site_grants(site_id,user_id,role) VALUES (?,?, 'viewer')").run(f.site.id, guest.id);
  expect((await f.ask(guest, f.question(), f.other.id)).status).toBe(404);
  expect((await events(await f.ask(guest, f.question()))).at(-1)).toMatchObject({ type: "done" });

  const member = await f.signUp("member");
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'viewer',1)").run(f.team.id, member.id);
  expect((await events(await f.ask(member, f.question()))).at(-1)).toMatchObject({ type: "done" });
  f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
  const locked = await f.ask(member, f.question());
  expect(locked.status).toBe(403);
  expect(await locked.json()).toMatchObject({ code: "two_factor_required" });
});

test("only owners and administrators change the team setting", async () => {
  const f = await fixture({ enable: false });
  const viewer = await f.signUp("viewer");
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'viewer',1)").run(f.team.id, viewer.id);
  const put = (who: { cookie: string }, enabled: unknown) =>
    f.request(`/api/teams/${f.team.id}/ai`, {
      method: "PUT",
      headers: { origin, cookie: who.cookie, "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
  expect((await put(viewer, true)).status).toBe(403);
  expect((await put(f.owner, "yes")).status).toBe(400);
  expect(await (await put(f.owner, true)).json()).toMatchObject({ configured: true, enabled: true, canManage: true });
  expect(await (await f.request(`/api/teams/${f.team.id}/ai`, { headers: { cookie: viewer.cookie } })).json()).toMatchObject({
    enabled: true,
    canManage: false,
  });
});

test("bad bodies are refused before the provider is called", async () => {
  const f = await fixture({ script: () => anthropicTurn({ text: "ok" }) });
  expect((await f.ask(f.owner, { messages: [], context: f.context })).status).toBe(400);
  expect((await f.ask(f.owner, { messages: [{ role: "user", content: "x".repeat(5000) }], context: f.context })).status).toBe(413);
  const huge = await f.request(`/api/sites/${f.site.id}/ask`, {
    method: "POST",
    headers: { origin, cookie: f.owner.cookie, "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(70000) }], context: f.context }),
  });
  expect(huge.status).toBe(413);
  expect(f.fake.requests).toHaveLength(0);
});

test("rate limits: daily cap refunds on provider 401 failure, charges on success, and burst answers 429", async () => {
  let failFirst = true;
  const daily = await fixture({
    daily: 1,
    script: () => (failFirst ? ((failFirst = false), new Response("echo of the question", { status: 401 })) : anthropicTurn({ text: "ok" })),
  });
  const firstOut = await events(await daily.ask(daily.owner, daily.question()));
  expect(firstOut).toEqual([{ type: "error", code: "ai_provider_auth", message: "The AI provider answered with HTTP 401" }]);
  // Quota was refunded on upstream auth failure, so the next valid call succeeds!
  const secondOut = await events(await daily.ask(daily.owner, daily.question()));
  expect(secondOut.at(-1)).toEqual({ type: "done", toolCalls: 0 });
  // Now the 1-per-day cap is exhausted.
  const limited = await daily.ask(daily.owner, daily.question());
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: "ai_daily_limit" });
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

  const burst = await fixture({ daily: 0, script: () => anthropicTurn({ text: "ok" }) });
  for (let i = 0; i < 10; i++) await events(await burst.ask(burst.owner, burst.question()));
  const blocked = await burst.ask(burst.owner, burst.question());
  expect(blocked.status).toBe(429);
  expect(await blocked.json()).toMatchObject({ code: "ai_rate_limited" });
});

test("a looping model is stopped at maxToolCalls with tool_choice none", async () => {
  const looping = await fixture({ maxToolCalls: 2, script: () => toolTurn({ metrics: ["visitors"], date_range: "7d" }) });
  const stopped = await events(await looping.ask(looping.owner, looping.question()));
  expect(stopped.filter((e) => e.type === "tool_call")).toHaveLength(2);
  expect(stopped.at(-1)).toMatchObject({ type: "error", code: "ai_tool_limit" });
  expect(looping.fake.requests.at(-1)!.body.tool_choice).toEqual({ type: "none" });
});

test("a client disconnect aborts the provider call and the in-flight analytics query", async () => {
  let providerAborted = false;
  const f = await fixture({
    script: (r, turn) => {
      if (turn === 0) return toolTurn({ metrics: ["visitors"], date_range: "7d" });
      r.signal.addEventListener("abort", () => {
        providerAborted = true;
      });
      return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const controller = new AbortController();
  const response = await f.request(`/api/sites/${f.site.id}/ask`, {
    method: "POST",
    signal: controller.signal,
    headers: { origin, cookie: f.owner.cookie, "content-type": "application/json" },
    body: JSON.stringify(f.question()),
  });
  const reader = response.body!.getReader();
  await reader.read();
  for (let i = 0; i < 100 && f.fake.requests.length < 2; i++) await Bun.sleep(10);
  expect(f.fake.requests).toHaveLength(2);
  await reader.cancel();
  for (let i = 0; i < 50 && !providerAborted; i++) await Bun.sleep(20);
  expect(providerAborted).toBe(true);
});

test("/health/ready reports the assistant without secrets", async () => {
  const f = await fixture();
  const body = await (await f.request("/health/ready")).json();
  expect(body.ai).toEqual({ configured: true, provider: "anthropic", model: "m" });
  expect(JSON.stringify(body)).not.toContain('"k"');
  const none = await fixture({ configure: false });
  expect((await (await none.request("/health/ready")).json()).ai).toEqual({ configured: false });
});

test("query_goals returns structured goals array and All time dashboard period clamps without 400", async () => {
  const f = await fixture({
    analyticsHandler: (path) => {
      if (path === "/goals") {
        return Response.json([
          { id: "g1", name: "Purchase", kind: "event", value: "Purchase", visitors: 15, events: 18, rate: 3.2 },
        ]);
      }
      return Response.json({ results: [], meta: { total_rows: 0 }, query: { metrics: ["visitors"], dimensions: [] } });
    },
    script: (_r, turn) =>
      turn === 0
        ? toolTurn({ date_range: "dashboard" }, "query_goals")
        : anthropicTurn({ text: "Purchase had 15 conversions (365-day window cap)." }),
  });
  const allTimeCtx = { start: 0, end: Date.parse("2026-12-11T12:00:00Z"), label: "all" };
  const response = await f.ask(f.owner, f.question("goals?", allTimeCtx));
  expect(response.status).toBe(200);
  const out = await events(response);
  const toolResult = out.find((e) => e.type === "tool_result");
  expect(toolResult).toMatchObject({
    ok: true,
    view: { table: { columns: ["name", "visitors", "events", "rate"], rows: [["Purchase", 15, 18, 3.2]] } },
  });
  const toolPayload = f.fake.requests[1]!.body.messages.at(-1).content[0].content as string;
  expect(toolPayload).toContain('"goals":[{"id":"g1"');
  expect(toolPayload).toContain('"clamped":true');
});
