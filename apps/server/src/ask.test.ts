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
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture(options: { script?: FakeScript; provider?: AiConfig["provider"]; configure?: boolean; enable?: boolean; daily?: number; maxToolCalls?: number } = {}) {
  const db = new ControlDatabase(":memory:");
  const analyticsRequests: { path: string; body: any }[] = [];
  const analytics = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json();
      analyticsRequests.push({ path: new URL(request.url).pathname, body });
      return Response.json({ results: [{ dimensions: ["/pricing"], metrics: [12] }, { dimensions: ["/"], metrics: [30] }], meta: { total_rows: 2 }, query: body.query });
    },
  });
  const fake = startFakeProvider(options.script ?? (() => new Response("unscripted", { status: 500 })));
  cleanups.push(() => { fake.stop(); analytics.stop(true); db.close(); });
  const kind = options.provider ?? "anthropic";
  const aiConfig: AiConfig = { provider: kind, apiKey: "k", model: "m", baseUrl: kind === "anthropic" ? fake.url : fake.url + "/v1", maxToolCalls: options.maxToolCalls ?? 4, userDailyRequests: options.daily ?? 100, timeoutMs: 20000 };
  const config: ServerConfig = {
    appUrl: origin, authSecret: crypto.randomUUID() + crypto.randomUUID(), allowSignup: true, trustProxy: false, internalSecret: crypto.randomUUID(),
    port: 8787, analyticsPort: 8788, analyticsUrl: analytics.url.href.replace(/\/$/, ""), sqlitePath: ":memory:", redisUrl: "redis://localhost:6379", dataDir: "/tmp", importsDir: "/tmp",
  };
  let peer = `198.51.100.${100 + ++fixtures}`;
  const app = createApp({
    config, db, getPeer: () => peer,
    queue: { enqueue: async () => {}, health: async () => {}, teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }) } as unknown as IngestQueue,
    ai: options.configure === false ? null : { config: aiConfig, provider: createAiProvider(aiConfig) },
  });
  const request = (path: string, init: RequestInit = {}) => app.handle(new Request(origin + path, init));
  const signUp = async (name: string) => {
    // Sign-up is limited per address; each test user comes from its own.
    peer = `203.0.113.${(++fixtures) % 250 + 1}`;
    const response = await request("/api/auth/sign-up/email", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ name, email: `${name}@example.test`, password: crypto.randomUUID() }) });
    expect(response.status).toBe(200);
    return { id: (await response.json()).user.id as string, cookie: response.headers.getSetCookie().map(v => v.split(";")[0]).join("; ") };
  };
  const owner = await signUp("owner");
  const team = db.teams(owner.id)[0]!;
  const site = db.createSite(owner.id, team.id, "ask.test", "UTC");
  const other = db.createSite(owner.id, team.id, "private.test", "UTC");
  if (options.enable !== false) setTeamAiEnabled(db, owner.id, team.id, true);
  const ask = (who: { cookie: string } | null, body: unknown, siteId = site.id, headers: Record<string, string> = {}) => request(`/api/sites/${siteId}/ask`, {
    method: "POST", headers: { origin, "content-type": "application/json", ...(who ? { cookie: who.cookie } : {}), ...headers }, body: JSON.stringify(body),
  });
  const context = { start: Date.parse("2026-12-01T00:00:00Z"), end: Date.parse("2026-12-08T00:00:00Z"), label: "Last 7 days" };
  const question = (text = "top pages?") => ({ messages: [{ role: "user", content: text }], context });
  return { db, owner, team, site, other, fake, analyticsRequests, signUp, request, ask, question, context };
}
async function events(response: Response) {
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return (await response.text()).split("\n\n").filter(Boolean).map(block => JSON.parse(block.split("\n").find(l => l.startsWith("data: "))!.slice(6))) as any[];
}
const toolTurn = (input: unknown, name = "query_analytics") => anthropicTurn({ tools: [{ id: "toolu_1", name, input }] });

test("a member's question runs the site's own tools in-process, streams steps and the answer, and sends no raw data", async () => {
  const f = await fixture({ script: (_r, turn) => turn === 0
    ? toolTurn({ siteId: "some-other-site", metrics: ["visitors"], dimensions: ["event:page"], date_range: ["2026-12-01", "2026-12-07"] })
    : anthropicTurn({ text: "Pricing had 12 visitors, 2026-12-01 to 2026-12-07." }) });
  const response = await f.ask(f.owner, f.question());
  expect(response.status).toBe(200);
  const out = await events(response);
  expect(out.map(e => e.type).filter(t => t !== "text")).toEqual(["tool_call", "tool_result", "done"]);
  expect(out[0]).toMatchObject({ type: "tool_call", name: "query_analytics" });
  expect(out[1]).toMatchObject({ type: "tool_result", ok: true, view: { table: { columns: ["event:page", "visitors"], total: 2 } } });
  expect(out.filter(e => e.type === "text").map(e => e.delta).join("")).toBe("Pricing had 12 visitors, 2026-12-01 to 2026-12-07.");
  expect(out.at(-1)).toEqual({ type: "done", toolCalls: 1 });
  // The model's siteId was ignored: the query ran for the site being asked about.
  expect(f.analyticsRequests).toHaveLength(1);
  expect(f.analyticsRequests[0]!.body).toMatchObject({ siteId: f.site.id, teamId: f.site.teamId });
  // The provider saw the site-fixed tool set, the dashboard context, and the tool result.
  const first = f.fake.requests[0]!.body;
  const names = first.tools.map((t: any) => t.name);
  expect(names).toContain("query_analytics");
  expect(names).toContain("resolve_dates");
  for (const hidden of ["list_sites", "list_boards", "get_board", "query_sessions_details", "query_session_timeline", "query_realtime_activity", "notification"]) expect(names.some((n: string) => n.includes(hidden))).toBe(false);
  for (const tool of first.tools) expect(JSON.stringify(tool.input_schema.properties ?? {})).not.toContain("siteId");
  expect(first.system[0].text).toContain("ask.test");
  expect(first.messages[0].content).toContain("Dashboard period \"Last 7 days\": 2026-12-01 to 2026-12-07 inclusive");
  const replay = f.fake.requests[1]!.body.messages.at(-1);
  expect(replay.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
  expect(JSON.parse(replay.content[0].content).results[0].dimensions).toEqual(["/pricing"]);
});

test("the openai-compatible provider works through the same endpoint", async () => {
  const f = await fixture({ provider: "openai-compatible", script: (_r, turn) => turn === 0
    ? openAiTurn({ tools: [{ id: "c1", name: "resolve_dates", args: "{\"from\":\"2026-12-01\",\"to\":\"2026-12-07\"}" }] })
    : openAiTurn({ text: "Seven days." }) });
  const out = await events(await f.ask(f.owner, f.question()));
  expect(out.find(e => e.type === "tool_result")).toMatchObject({ ok: true });
  expect(out.at(-1)).toMatchObject({ type: "done" });
  const result = JSON.parse(f.fake.requests[1]!.body.messages.at(-1).content);
  expect(result).toMatchObject({ timezone: "UTC", start: Date.parse("2026-12-01T00:00:00Z"), end: Date.parse("2026-12-08T00:00:00Z"), days: 7 });
});

test("a tool error and an oversized result reach the model as bounded text", async () => {
  const f = await fixture({ script: (_r, turn) => turn === 0
    ? anthropicTurn({ tools: [{ id: "a", name: "query_analytics", input: { metrics: ["nope"], date_range: "7d" } }, { id: "b", name: "no_such_tool", input: {} }] })
    : anthropicTurn({ text: "Could not run it." }) });
  const out = await events(await f.ask(f.owner, f.question()));
  expect(out.filter(e => e.type === "tool_result").map(e => e.ok)).toEqual([false, false]);
  const results = f.fake.requests[1]!.body.messages.at(-1).content;
  expect(results[0].is_error).toBe(true);
  expect(results[1].content).toContain("Unknown tool");
  expect(f.analyticsRequests).toHaveLength(0);
});

test("authorization: not configured, team setting off, guests, locked members, strangers, no session and API keys are all refused", async () => {
  const off = await fixture({ enable: false });
  const refused = await off.ask(off.owner, off.question());
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "ai_disabled" });
  expect(off.fake.requests).toHaveLength(0);
  expect((await (await off.request(`/api/sites/${off.site.id}/ask`, { headers: { cookie: off.owner.cookie } })).json())).toMatchObject({ configured: true, teamEnabled: false, canManage: true });

  const none = await fixture({ configure: false });
  const unconfigured = await none.ask(none.owner, none.question());
  expect(unconfigured.status).toBe(503);
  expect(await unconfigured.json()).toMatchObject({ code: "ai_not_configured" });

  const f = await fixture({ script: () => anthropicTurn({ text: "ok" }) });
  // A signed-out caller (a public share page visitor) and an API key get nothing.
  expect((await f.ask(null, f.question())).status).toBe(401);
  expect((await f.ask(null, f.question(), f.site.id, { authorization: "Bearer evk_not_a_session" })).status).toBe(401);
  // A guest without a grant on the site, and someone who is not a member at all.
  const guest = await f.signUp("guest");
  f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'guest',1)").run(f.team.id, guest.id);
  expect((await f.ask(guest, f.question())).status).toBe(404);
  const stranger = await f.signUp("stranger");
  expect((await f.ask(stranger, f.question())).status).toBe(404);
  // A guest granted one site may ask about that site only.
  f.db.sqlite.query("INSERT INTO site_grants(site_id,user_id,role) VALUES (?,?, 'viewer')").run(f.site.id, guest.id);
  expect((await f.ask(guest, f.question(), f.other.id)).status).toBe(404);
  expect((await events(await f.ask(guest, f.question()))).at(-1)).toMatchObject({ type: "done" });
  // A member of a team that requires two-factor authentication, without it, is locked out.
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
  const put = (who: { cookie: string }, enabled: unknown) => f.request(`/api/teams/${f.team.id}/ai`, { method: "PUT", headers: { origin, cookie: who.cookie, "content-type": "application/json" }, body: JSON.stringify({ enabled }) });
  expect((await put(viewer, true)).status).toBe(403);
  expect((await put(f.owner, "yes")).status).toBe(400);
  expect(await (await put(f.owner, true)).json()).toMatchObject({ configured: true, enabled: true, canManage: true });
  expect(await (await f.request(`/api/teams/${f.team.id}/ai`, { headers: { cookie: viewer.cookie } })).json()).toMatchObject({ enabled: true, canManage: false });
});

test("bad bodies are refused before the provider is called", async () => {
  const f = await fixture({ script: () => anthropicTurn({ text: "ok" }) });
  expect((await f.ask(f.owner, { messages: [], context: f.context })).status).toBe(400);
  expect((await f.ask(f.owner, { messages: [{ role: "user", content: "x".repeat(5000) }], context: f.context })).status).toBe(413);
  const huge = await f.request(`/api/sites/${f.site.id}/ask`, { method: "POST", headers: { origin, cookie: f.owner.cookie, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(70000) }], context: f.context }) });
  expect(huge.status).toBe(413);
  expect(f.fake.requests).toHaveLength(0);
});

test("rate limits: the daily cap and the per-minute burst answer 429 with Retry-After", async () => {
  const daily = await fixture({ daily: 2, script: () => anthropicTurn({ text: "ok" }) });
  for (let i = 0; i < 2; i++) await events(await daily.ask(daily.owner, daily.question()));
  const limited = await daily.ask(daily.owner, daily.question());
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: "ai_daily_limit" });
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

  const burst = await fixture({ daily: 0, script: () => anthropicTurn({ text: "ok" }) });
  for (let i = 0; i < 10; i++) await events(await burst.ask(burst.owner, burst.question()));
  const second = await burst.ask(burst.owner, burst.question());
  expect(second.status).toBe(429);
  expect(await second.json()).toMatchObject({ code: "ai_rate_limited" });
});

test("a provider error is reported in the stream without provider text; the tool-call limit stops a looping model", async () => {
  const failing = await fixture({ script: () => new Response("echo of the question", { status: 401 }) });
  const out = await events(await failing.ask(failing.owner, failing.question()));
  expect(out).toEqual([{ type: "error", code: "ai_provider_auth", message: "The AI provider answered with HTTP 401" }]);

  const looping = await fixture({ maxToolCalls: 2, script: () => toolTurn({ metrics: ["visitors"], date_range: "7d" }) });
  const stopped = await events(await looping.ask(looping.owner, looping.question()));
  expect(stopped.filter(e => e.type === "tool_call")).toHaveLength(2);
  expect(stopped.at(-1)).toMatchObject({ type: "error", code: "ai_tool_limit" });
});

test("a client disconnect aborts the provider call and the in-flight analytics query", async () => {
  let providerAborted = false;
  const f = await fixture({ script: (r, turn) => { if (turn === 0) return toolTurn({ metrics: ["visitors"], date_range: "7d" }); r.signal.addEventListener("abort", () => { providerAborted = true; }); return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } }); } });
  const controller = new AbortController();
  const response = await f.request(`/api/sites/${f.site.id}/ask`, { method: "POST", signal: controller.signal, headers: { origin, cookie: f.owner.cookie, "content-type": "application/json" }, body: JSON.stringify(f.question()) });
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
  expect(JSON.stringify(body)).not.toContain("\"k\"");
  const none = await fixture({ configure: false });
  expect((await (await none.request("/health/ready")).json()).ai).toEqual({ configured: false });
});
