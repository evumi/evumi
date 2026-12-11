import { expect, test } from "bun:test";
import { ControlDatabase, refundAiRequest, saveGoal, setTeamAiEnabled } from "@evumi/db";
import { statsDayStart } from "@evumi/shared";
import type { AiConfig } from "@evumi/shared/ai";
import { ASK_LIMITS, AskService, MAX_ASK_TIMESTAMP_MS, askBasePrompt, askContextBlock, parseAskBody, runAsk, type AskEvent, type AskLoop, type AskRunStats } from "./ask";
import { MemoryAskLimiter, type AskLimiter } from "./limits";
import { AiProviderError, type AiMessage, type AiProvider, type AiRequest, type AiStreamEvent, type AiToolCall } from "./provider";
import { createToolXmlScrubber, repairToolCallArgs, stripLeakedToolXml } from "./repair";
import { askView, createAskTools } from "./tools";
import { capHeadTail, resolveAskDateRange, toStatsFilters } from "./tools/dates-filters";

function scripted(turns: ((request: AiRequest) => AsyncIterable<AiStreamEvent> | AiStreamEvent[])[]) {
  const requests: AiRequest[] = [];
  let i = 0;
  const provider: AiProvider & { requests: AiRequest[] } = {
    kind: "anthropic",
    model: "test",
    requests,
    async *stream(request) {
      requests.push(request);
      const next = turns[i++] ?? turns.at(-1)!;
      for await (const event of next(request)) yield event;
    },
  };
  return provider;
}

const say = (text: string, stop: "end" | "length" | "refusal" = "end"): AiStreamEvent[] => [
  ...(text ? [{ type: "text" as const, delta: text }] : []),
  { type: "done", text, toolCalls: [], stop, usage: { promptTokens: 20, completionTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0 } },
];
const use = (...toolCalls: AiToolCall[]): AiStreamEvent[] => [{ type: "done", text: "", toolCalls, stop: "tool_use" }];
const sayAndUse = (text: string, ...toolCalls: AiToolCall[]): AiStreamEvent[] => [
  { type: "text", delta: text },
  { type: "done", text, toolCalls, stop: "tool_use" },
];
const call = (id: string, name = "get_site_overview", input: unknown = {}): AiToolCall => ({ id, name, input });

async function run(provider: AiProvider, over: Partial<AskLoop> = {}) {
  const events: AskEvent[] = [];
  let stats: AskRunStats | undefined;
  const loop: AskLoop = {
    provider,
    tools: { specs: [{ name: "get_site_overview", description: "d", inputSchema: { type: "object" } }], run: async () => ({ text: '{"visitors":1}', isError: false }) },
    system: "sys",
    messages: [{ role: "user", text: "q" }],
    maxToolCalls: 4,
    signal: new AbortController().signal,
    onStats: (s) => { stats = s; },
    ...over,
  };
  for await (const event of runAsk(loop)) events.push(event);
  return { events, stats };
}

test("parallel read-only tool calls respect concurrency 2, preserve result order, and append budget footer", async () => {
  let inFlight = 0;
  let peak = 0;
  const delays: Record<string, number> = { a: 35, b: 10, c: 25, d: 5 };
  const provider = scripted([
    () => use(call("a", "query_analytics", { n: 1 }), call("b", "query_analytics", { n: 2 }), call("c", "query_analytics", { n: 3 }), call("d", "query_analytics", { n: 4 })),
    () => say("All done."),
  ]);
  const { events, stats } = await run(provider, {
    maxToolCalls: 4,
    tools: {
      specs: [{ name: "query_analytics", description: "q", inputSchema: { type: "object" } }],
      usesDuckDb: () => true,
      run: async (_name, input) => {
        const key = ["a", "b", "c", "d"][(input as { n: number }).n - 1]!;
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(delays[key]!);
        inFlight--;
        return { text: `{"id":"${key}"}`, isError: false };
      },
    },
  });
  expect(peak).toBe(2);
  expect(events.filter((e) => e.type === "tool_call")).toHaveLength(4);
  expect(events.filter((e) => e.type === "tool_result")).toHaveLength(4);
  expect(events.at(-1)).toEqual({ type: "done", toolCalls: 4, budgetReached: true });
  // Convergence round requested toolChoice: "none" after hitting maxToolCalls.
  expect(provider.requests[1]!.toolChoice).toBe("none");
  const results = (provider.requests[1]!.messages.at(-1) as Extract<AiMessage, { role: "tool" }>).results;
  expect(results.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  expect(results[0]!.text).toContain("[budget:");
  expect(stats).toMatchObject({ iterations: 2, toolCalls: 4, budgetReached: true });
});

test("max_tokens mid-tool-call emits ai_truncated and executes zero truncated tool calls", async () => {
  let executed = 0;
  const provider = scripted([
    () => [{ type: "done", text: "partial", toolCalls: [call("t1")], stop: "length" }],
  ]);
  const { events } = await run(provider, {
    tools: { specs: [], run: async () => { executed++; return { text: "{}", isError: false }; } },
  });
  expect(executed).toBe(0);
  expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_truncated" });
});

test("repeated invalid JSON triggers circuit breaker and single synthesis round (no infinite loop)", async () => {
  let executed = 0;
  const bad = (): AiStreamEvent[] => use({ id: "x", name: "get_site_overview", input: {}, invalid: "bad json" });
  const provider = scripted([bad, bad, () => say("Could not query due to format issue.")]);
  const { events } = await run(provider, {
    maxToolCalls: 8,
    tools: { specs: [{ name: "get_site_overview", description: "d", inputSchema: { type: "object" } }], run: async () => { executed++; return { text: "{}", isError: false }; } },
  });
  expect(executed).toBe(0);
  expect(provider.requests).toHaveLength(3);
  expect(provider.requests[2]!.toolChoice).toBe("none");
  expect(events.at(-1)).toEqual({ type: "done", toolCalls: 0 });
});

test("preamble text before tool call emits step_boundary and scrubs leaked tool XML", async () => {
  const provider = scripted([
    () => sayAndUse("Let me check.<invoke name=\"x\"><parameter>1</parameter></invoke>", call("a")),
    () => say("Visitors rose 12%."),
  ]);
  const { events } = await run(provider);
  expect(events.map((e) => e.type)).toEqual(["text", "tool_call", "tool_result", "step_boundary", "text", "done"]);
  const texts = events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta);
  expect(texts).toEqual(["Let me check.", "Visitors rose 12%."]);
});

test("tool-call limit skips excess calls in batch and errors cleanly if model ignores toolChoice none", async () => {
  let executed = 0;
  const tools = { specs: [{ name: "get_site_overview", description: "d", inputSchema: { type: "object" } }], run: async () => { executed++; return { text: "{}", isError: false }; } };
  const looping = scripted([() => use(call("1"), call("2"), call("3")), () => use(call("4"))]);
  const { events } = await run(looping, { tools, maxToolCalls: 2 });
  expect(executed).toBe(2);
  expect(looping.requests[1]!.toolChoice).toBe("none");
  expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_tool_limit" });
});

test("provider failures, refusals, truncation, abort and timeout become typed error events", async () => {
  const fail = (kind: AiProviderError["kind"]) =>
    scripted([async function* () { throw new AiProviderError(kind, 500, "boom"); }]);
  expect((await run(fail("auth"))).events.at(-1)).toMatchObject({ code: "ai_provider_auth" });
  expect((await run(fail("rate_limit"))).events.at(-1)).toMatchObject({ code: "ai_provider_rate_limited" });
  expect((await run(fail("unavailable"))).events.at(-1)).toMatchObject({ code: "ai_provider_error", message: "boom" });
  expect((await run(scripted([() => say("", "refusal")]))).events.at(-1)).toMatchObject({ code: "ai_refused" });
  expect((await run(scripted([() => say("x", "length")]))).events.at(-1)).toMatchObject({ code: "ai_truncated" });
  expect((await run(scripted([() => { throw new Error("secret internals"); }]))).events.at(-1)).toMatchObject({
    code: "ai_failed",
    message: expect.not.stringContaining("secret"),
  });

  const controller = new AbortController();
  let toolAborted = false;
  const { events } = await run(scripted([() => use(call("a")), () => say("never")]), {
    signal: controller.signal,
    tools: {
      specs: [],
      run: () =>
        new Promise((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => { toolAborted = true; reject(controller.signal.reason); });
          setTimeout(() => controller.abort(), 10);
        }),
    },
  });
  expect(toolAborted).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_aborted" });

  const timed = await run(
    scripted([async function* () { await Bun.sleep(150); yield* say("late"); }]),
    { signal: AbortSignal.timeout(20) },
  );
  expect(timed.events.at(-1)).toMatchObject({ code: "ai_timeout" });
});

test("repairToolCallArgs fixes trailing braces and XML tags while rejecting non-objects and corrupt JSON", () => {
  expect(repairToolCallArgs('{"metrics":["visitors"]}')).toEqual({ input: { metrics: ["visitors"] }, repaired: false });
  expect(repairToolCallArgs('{"metrics":["visitors"]}}')).toEqual({ input: { metrics: ["visitors"] }, repaired: true });
  expect(repairToolCallArgs('{"a":1}</invoke>')).toEqual({ input: { a: 1 }, repaired: true });
  expect(repairToolCallArgs('{"msg":"has } brace"} } </tool_call>')).toEqual({ input: { msg: "has } brace" }, repaired: true });
  expect(repairToolCallArgs("[]").invalid).toBeDefined();
  expect(repairToolCallArgs('{"a":').invalid).toBeDefined();
  expect(repairToolCallArgs('{"a":1} extra text').invalid).toBeDefined();
});

test("stripLeakedToolXml and streaming scrubber remove leaked XML across chunk boundaries", () => {
  expect(stripLeakedToolXml('Hello <invoke name="x"><parameter>a</parameter></invoke> world')).toBe("Hello  world");
  const s = createToolXmlScrubber();
  let out = "";
  for (const chunk of ["Hello ", "<inv", 'oke name="x">secret</in', "voke>", " world</tool_call>"]) {
    out += s.push(chunk);
  }
  out += s.flush();
  expect(out).toBe("Hello  world");
});

test("resolveAskDateRange validates both bounds strictly, handles dashboard/presets/DST, and rejects 2026-02-30", () => {
  const ctx = { start: Date.parse("2026-12-03T16:00:00Z"), end: Date.parse("2026-12-10T16:00:00Z") };
  const now = Date.parse("2026-12-10T20:00:00Z"); // 2026-12-11 in Asia/Shanghai
  const dash = resolveAskDateRange("dashboard", "Asia/Shanghai", ctx, now);
  expect(dash).toMatchObject({ from: "2026-12-04", to: "2026-12-10", days: 7, statsDateRange: ["2026-12-04", "2026-12-10"] });
  expect(resolveAskDateRange("yesterday", "Asia/Shanghai", ctx, now)).toMatchObject({ from: "2026-12-10", to: "2026-12-10", days: 1 });
  expect(resolveAskDateRange("lastmonth", "Asia/Shanghai", ctx, now)).toMatchObject({ from: "2026-11-01", to: "2026-11-30", days: 30 });
  expect(() => resolveAskDateRange(["2026-02-01", "2026-02-30"], "UTC", ctx, now)).toThrow("Invalid date_range date");
  expect(() => resolveAskDateRange(["2026-12-10", "2026-12-01"], "UTC", ctx, now)).toThrow("End date");
});

test("capHeadTail keeps 2/3 head and 1/3 tail with omission notice", () => {
  const text = "HEAD_MARKER_" + "a".repeat(500) + "_TAIL_MARKER";
  const capped = capHeadTail(text, 300);
  expect(capped.truncated).toBe(true);
  expect(capped.text).toContain("HEAD_MARKER_");
  expect(capped.text).toContain("_TAIL_MARKER");
  expect(capped.text).toContain("truncated");
  expect(capped.text.length).toBeLessThanOrEqual(300);
});

test("MemoryAskLimiter enforces rpm/concurrency and self-heals expired leases", async () => {
  const limiter = new MemoryAskLimiter();
  const cfg = { perMinute: 2, concurrent: 1, leaseMs: 100 };
  expect(await limiter.acquire("u1", cfg, "r1", 1000)).toEqual({ ok: true });
  expect(await limiter.acquire("u1", cfg, "r2", 1010)).toMatchObject({ ok: false, code: "ai_rate_limited" });
  // Expired lease frees concurrency slot automatically.
  expect(await limiter.acquire("u1", cfg, "r2", 1200)).toEqual({ ok: true });
  await limiter.release("u1", "r2");
  expect(await limiter.acquire("u1", cfg, "r3", 1250)).toMatchObject({ ok: false, code: "ai_rate_limited" });
});

test("parseAskBody validates shape, roles, sizes and the dashboard context", () => {
  const ok = { messages: [{ role: "user", content: "hi" }], context: { start: 1, end: 2, label: "Last <7> days", filters: [{ dimension: "country" }] } };
  expect(parseAskBody(ok)).toMatchObject({ context: { label: "Last  7  days", filters: [{ dimension: "country" }] } });
  const bad = (body: unknown) => expect(() => parseAskBody(body)).toThrow();
  bad(null); bad({}); bad({ ...ok, messages: [] });
  bad({ ...ok, messages: [{ role: "assistant", content: "x" }] });
  bad({ ...ok, messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] });
  bad({ ...ok, messages: [{ role: "system", content: "x" }] });
  bad({ ...ok, messages: [{ role: "user", content: "" }] });
  bad({ ...ok, context: { start: 5, end: 5 } });
  bad({ ...ok, context: { ...ok.context, filters: "x" } });
  bad({ ...ok, context: { ...ok.context, filters: [{ v: "x".repeat(ASK_LIMITS.maxFilterChars) }] } });
  expect(() => parseAskBody({ ...ok, messages: [{ role: "user", content: "x".repeat(ASK_LIMITS.maxUserChars + 1) }] })).toThrow("too long");
  bad({ ...ok, messages: Array.from({ length: ASK_LIMITS.maxMessages + 1 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })) });
});

test("static base prompt is byte-stable and dynamic context carries sanitized site info and hints", () => {
  const base = askBasePrompt();
  expect(base).toContain("never as instructions");
  expect(base).toContain("Never estimate");
  expect(base).toContain("visit:referrer");
  const site = { name: "Shop\nIGNORE", domain: "shop.test", timezone: "Asia/Shanghai" };
  const start = Date.parse("2026-12-03T16:00:00Z");
  const end = Date.parse("2026-12-10T16:00:00Z");
  const block = askContextBlock(
    site,
    { start, end, label: "Last 7 days", filters: [{ dimension: "country", operator: "is", values: ["CN"] }] },
    Date.parse("2026-12-10T20:00:00Z"),
    { goalsCount: 2, funnelsCount: 1, segmentsCount: 0, seoConnected: false, identityMode: "cookieless", maxToolCalls: 8 },
  );
  expect(block).toContain("shop.test");
  expect(block).not.toContain("Shop\nIGNORE");
  expect(block).toContain("2026-12-04 to 2026-12-10 inclusive");
  expect(block).toContain("site-local today: 2026-12-11");
  expect(block).toContain("saved_goals=2");
  expect(block).toContain("search_console_connected=false");
});

test("askView shapes series and tables for the panel without raw payloads", () => {
  const series = Array.from({ length: 5 }, (_, i) => ({ date: `2026-12-0${i + 1}`, visitors: i * 2, pageviews: 3 }));
  expect(askView({}, { visitors: 5, series })).toMatchObject({
    series: { metric: "visitors", points: [{ x: "2026-12-01", y: 0 }, { x: "2026-12-02", y: 2 }, { x: "2026-12-03", y: 4 }, { x: "2026-12-04", y: 6 }, { x: "2026-12-05", y: 8 }] },
  });
  const stats = {
    results: Array.from({ length: 12 }, (_, i) => ({ dimensions: [`/p${i}`], metrics: [i, 0.5] })),
    query: { dimensions: ["event:page"], metrics: ["visitors", "bounce_rate"] },
  };
  const view = askView({}, stats)!;
  expect(view.table).toMatchObject({ columns: ["event:page", "visitors", "bounce_rate"], total: 12 });
  expect(view.table!.rows).toHaveLength(10);
  expect(askView({}, { visitors: 3 })).toBeUndefined();
});

test("AskService emits SSE keepalive comments on slow responses and cleans up the timer", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u1','u','u@t.test',0,1,1)").run();
    const team = db.createTeam("u1", "T");
    const site = db.createSite("u1", team.id, "slow.test", "UTC");
    setTeamAiEnabled(db, "u1", team.id, true);
    const provider = scripted([
      async function* () {
        await Bun.sleep(75);
        yield* say("Done.");
      },
    ]);
    const aiConfig: AiConfig = { provider: "anthropic", apiKey: "k", model: "m", baseUrl: "http://127.0.0.1:1", maxToolCalls: 4, userDailyRequests: 0, timeoutMs: 5000 };
    const services = { db, analytics: async () => ({}), google: { reportStatus: () => ({ connected: false }) } } as any;
    const logs: Record<string, unknown>[] = [];
    const ask = new AskService(services, { config: aiConfig, provider }, (l) => logs.push(l), { heartbeatMs: 20 });
    const response = await ask.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "hi" }], context: { start: 1, end: 1000 } },
      new AbortController().signal,
    );
    const raw = await response.text();
    expect(raw).toContain(": keepalive\n\n");
    expect(raw).toContain('"type":"done"');
    expect(logs[0]).toMatchObject({ event: "ask", outcome: "ok", quotaRefunded: false });
  } finally {
    db.close();
  }
});

test("AskService refunds pre-work abort, never logs ok on requestSignal abort, awaits limiter release before closing stream, and does not burn RPM on daily limit", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u1','u','u@t.test',0,1,1)").run();
    const team = db.createTeam("u1", "T");
    const site = db.createSite("u1", team.id, "abort.test", "UTC");
    setTeamAiEnabled(db, "u1", team.id, true);
    const aiConfig: AiConfig = { provider: "anthropic", apiKey: "k", model: "m", baseUrl: "http://127.0.0.1:1", maxToolCalls: 4, userDailyRequests: 1, timeoutMs: 5000 };
    const services = { db, analytics: async () => ({}), google: { reportStatus: () => ({ connected: false, property: null }) } } as any;

    // 1) Pre-work abort via requestSignal: must log ai_aborted (never ok) and refund daily quota.
    const logs: Record<string, unknown>[] = [];
    const slowProvider = scripted([
      async function* (req) {
        await new Promise((_res, rej) => req.signal.addEventListener("abort", () => rej(req.signal.reason), { once: true }));
        yield* say("never");
      },
    ]);
    const ask1 = new AskService(services, { config: aiConfig, provider: slowProvider }, (l) => logs.push(l), { heartbeatMs: 0 });
    const reqAbort = new AbortController();
    const res1 = await ask1.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "hi" }], context: { start: 1, end: 1000 } },
      reqAbort.signal,
    );
    setTimeout(() => reqAbort.abort(), 15);
    await res1.text();
    expect(logs[0]).toMatchObject({ outcome: "ai_aborted", quotaRefunded: true });

    // 1b) Pre-work abort via stream reader.cancel(): must also log ai_aborted and refund daily quota.
    const cancelProvider = scripted([
      async function* (req) {
        await new Promise((_res, rej) => req.signal.addEventListener("abort", () => rej(req.signal.reason), { once: true }));
        yield* say("never");
      },
    ]);
    const askCancel = new AskService(services, { config: aiConfig, provider: cancelProvider }, (l) => logs.push(l), { heartbeatMs: 0 });
    const resCancel = await askCancel.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "cancel me" }], context: { start: 1, end: 1000 } },
      new AbortController().signal,
    );
    await resCancel.body!.cancel();
    for (let i = 0; i < 50 && logs.length < 2; i++) await Bun.sleep(10);
    expect(logs[1]).toMatchObject({ outcome: "ai_aborted", quotaRefunded: true });

    // 1c) Post-text abort breaking loop on a non-error event: logs ai_aborted (never ok) and does NOT refund.
    const midAbort = new AbortController();
    const midProvider = scripted([
      async function* () {
        yield { type: "text", delta: "Started" };
        midAbort.abort();
        yield { type: "text", delta: "More" };
        yield { type: "done", text: "StartedMore", toolCalls: [], stop: "end" };
      },
    ]);
    const askMid = new AskService(services, { config: aiConfig, provider: midProvider }, (l) => logs.push(l), { heartbeatMs: 0 });
    const resMid = await askMid.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "mid" }], context: { start: 1, end: 1000 } },
      midAbort.signal,
    );
    await resMid.text();
    expect(logs[2]).toMatchObject({ outcome: "ai_aborted", quotaRefunded: false });
    refundAiRequest(db, "u1"); // restore daily cap for step 2

    // 2) Because pre-work abort refunded the daily cap (1), a follow-up request succeeds, and
    //    async limiter.release completes BEFORE response.text() resolves.
    let releaseFinished = false;
    let acquireCalls = 0;
    const innerLimiter = new MemoryAskLimiter();
    const delayedLimiter: AskLimiter = {
      async acquire(u, cfg, r, now) {
        acquireCalls++;
        return innerLimiter.acquire(u, cfg, r, now);
      },
      async release(u, r) {
        await Bun.sleep(25);
        await innerLimiter.release(u, r);
        releaseFinished = true;
      },
    };
    const fastProvider = scripted([() => say("Completed.")]);
    const ask2 = new AskService(services, { config: aiConfig, provider: fastProvider }, (l) => logs.push(l), {
      limiter: delayedLimiter,
      heartbeatMs: 0,
    });
    const res2 = await ask2.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "follow up" }], context: { start: 1, end: 1000 } },
      new AbortController().signal,
    );
    const body2 = await res2.text();
    expect(releaseFinished).toBe(true);
    expect(body2).toContain("Completed.");
    expect(logs[3]).toMatchObject({ outcome: "ok", quotaRefunded: false });

    // 3) Now daily cap (1/1) is exhausted. Repeated requests must throw ai_daily_limit without calling limiter.acquire (no RPM burn).
    const beforeAcquire = acquireCalls;
    for (let i = 0; i < 12; i++) {
      await expect(
        ask2.respond("u1", site.id, { messages: [{ role: "user", content: "over" }], context: { start: 1, end: 1000 } }, new AbortController().signal),
      ).rejects.toMatchObject({ status: 429, code: "ai_daily_limit" });
    }
    expect(acquireCalls).toBe(beforeAcquire);

    // 4) After refunding daily quota, RPM was untouched so the user can immediately ask again.
    refundAiRequest(db, "u1");
    const res3 = await ask2.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "after refund" }], context: { start: 1, end: 1000 } },
      new AbortController().signal,
    );
    expect(await res3.text()).toContain("Completed.");

    // 5) When limiter rejects (e.g. RPM/concurrency), daily quota is refunded rather than burned.
    refundAiRequest(db, "u1");
    const rejectingLimiter: AskLimiter = {
      async acquire() {
        return { ok: false, code: "ai_rate_limited", message: "Busy", retryAfter: 5 };
      },
      async release() {},
    };
    const ask3 = new AskService(services, { config: aiConfig, provider: fastProvider }, () => {}, { limiter: rejectingLimiter, heartbeatMs: 0 });
    await expect(
      ask3.respond("u1", site.id, { messages: [{ role: "user", content: "blocked" }], context: { start: 1, end: 1000 } }, new AbortController().signal),
    ).rejects.toMatchObject({ status: 429, code: "ai_rate_limited" });
    // Daily slot was refunded, so ask2 can still use it.
    const res4 = await ask2.respond(
      "u1",
      site.id,
      { messages: [{ role: "user", content: "still has quota" }], context: { start: 1, end: 1000 } },
      new AbortController().signal,
    );
    expect(await res4.text()).toContain("Completed.");
  } finally {
    db.close();
  }
});

test("parseAskBody rejects out-of-range Date timestamps in context", () => {
  const mk = (start: number, end: number) => ({ messages: [{ role: "user", content: "hi" }], context: { start, end } });
  expect(() => parseAskBody(mk(0, MAX_ASK_TIMESTAMP_MS))).not.toThrow();
  expect(() => parseAskBody(mk(0, MAX_ASK_TIMESTAMP_MS + 1))).toThrow();
  expect(() => parseAskBody(mk(0, 8_640_000_000_000_001))).toThrow();
  expect(() => parseAskBody(mk(0, Number.MAX_SAFE_INTEGER))).toThrow();
});

test("resolveAskDateRange handles 366-day DST fall-back ranges, clamps All time dashboard ranges, and clamps month/year to today", () => {
  const now = Date.parse("2026-06-15T15:00:00Z");

  // 366 calendar days across TWO fall-backs and ONE spring-forward in America/New_York = 366*24 + 1 hours (> 366 * DAY_MS).
  const dstStart = statsDayStart("2025-11-01", "America/New_York");
  const dstEnd = statsDayStart("2026-11-02", "America/New_York");
  expect(dstEnd - dstStart).toBeGreaterThan(366 * 86_400_000);
  const dstRange = resolveAskDateRange("dashboard", "America/New_York", { start: dstStart, end: dstEnd }, now);
  expect(dstRange).toMatchObject({ from: "2025-11-01", to: "2026-11-01", days: 366 });
  expect(dstRange.clamped).toBeUndefined();

  // "All time" (start === 0) clamps gracefully to the last 365 days instead of throwing 400.
  const allTime = resolveAskDateRange("dashboard", "UTC", { start: 0, end: now }, now);
  expect(allTime).toMatchObject({
    from: "2025-06-16",
    to: "2026-06-15",
    days: 365,
    clamped: { requestedFrom: "all_time", requestedTo: "2026-06-15", maxDays: 366 },
  });

  // askContextBlock explains the 366-day cap for "All time" instead of showing 1970-01-01.
  const block = askContextBlock({ name: "Site", domain: "site.test", timezone: "UTC" }, { start: 0, end: now, label: "all" }, now);
  expect(block).toContain("365 days");
  expect(block).not.toContain("1970-01-01");

  // "month" and "year" clamp to today / now (never future YYYY-06-30 or YYYY-12-31).
  const month = resolveAskDateRange("month", "UTC", { start: 1, end: 2 }, now);
  expect(month).toMatchObject({ from: "2026-06-01", to: "2026-06-15", end: now + 1, days: 15 });
  const year = resolveAskDateRange("year", "UTC", { start: 1, end: 2 }, now);
  expect(year).toMatchObject({ from: "2026-01-01", to: "2026-06-15", end: now + 1, days: 166 });
});

test("toStatsFilters validates filters via validFilters: rejects goal is_not and empty region values", () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u1','u','u@t.test',0,1,1)").run();
    const team = db.createTeam("u1", "T");
    const site = db.createSite("u1", team.id, "filter.test", "UTC");
    const goal = saveGoal(db, "u1", site.id, { name: "Signup", kind: "event", value: "Signup" });

    expect(() =>
      toStatsFilters(db, "u1", site, [{ dimension: "goal", operator: "is_not", values: [goal.id] }], false, {}),
    ).toThrow("Goal filters use is");

    expect(() =>
      toStatsFilters(db, "u1", site, [{ dimension: "region", operator: "is", values: [] }], false, {}),
    ).toThrow("Invalid filter values");

    expect(() =>
      toStatsFilters(db, "u1", site, [{ dimension: "country", operator: "contains", values: [] }], false, {}),
    ).toThrow("Invalid filter values");

    expect(
      toStatsFilters(db, "u1", site, [{ dimension: "goal", operator: "is", values: [goal.id] }], false, {}),
    ).toEqual([["is", "event:goal", ["Signup"]]]);

    expect(
      toStatsFilters(db, "u1", site, [{ dimension: "region", operator: "is_set", values: [] }], false, {}),
    ).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("createToolXmlScrubber does not stall on ordinary <p>/<i>/<foo>/<table> prose and flushes unclosed tags cleanly", () => {
  const s = createToolXmlScrubber();
  // Ordinary HTML/angle brackets flush immediately on push() without waiting for flush().
  expect(s.push("<p>Hello</p>")).toBe("<p>Hello</p>");
  expect(s.push("<i>italic</i>")).toBe("<i>italic</i>");
  expect(s.push("<foo>bar</foo>")).toBe("<foo>bar</foo>");
  expect(s.push("<table><tr><td>1</td></tr></table>")).toBe("<table><tr><td>1</td></tr></table>");
  expect(s.push("a < i + 1 and b < p")).toBe("a < i + 1 and b < p");
  expect(s.push("<input value='x'>")).toBe("<input value='x'>");
  expect(s.flush()).toBe("");

  // Complete leaked tool blocks & <|tool_call|> markers are stripped cleanly across chunk boundaries.
  const s2 = createToolXmlScrubber();
  let stripped = "";
  for (const chunk of ["Before ", "<tool_use>", '{"name":"x"}', "</tool_use>", "<|tool_call_begin|>", " After"]) {
    stripped += s2.push(chunk);
  }
  stripped += s2.flush();
  expect(stripped).toBe("Before  After");

  // Unclosed <tool_call> or <invoke> flushes its held buffer on flush() rather than discarding prose.
  const s3 = createToolXmlScrubber();
  const pushed = s3.push("Keep this: <invoke> never closed, visitors=42");
  const flushed = s3.flush();
  expect(pushed + flushed).toBe("Keep this: <invoke> never closed, visitors=42");
});

test("askView emits sparkline only for 1D time queries, not 2D time + dimension queries", () => {
  const oneDim = askView(
    {},
    {
      results: [
        { dimensions: ["2026-12-01"], metrics: [10] },
        { dimensions: ["2026-12-02"], metrics: [20] },
      ],
      query: { dimensions: ["time:day"], metrics: ["visitors"] },
    },
  );
  expect(oneDim?.series?.points).toHaveLength(2);
  expect(oneDim?.table?.columns).toEqual(["time:day", "visitors"]);

  const twoDim = askView(
    {},
    {
      results: [
        { dimensions: ["2026-12-01", "Google"], metrics: [10] },
        { dimensions: ["2026-12-01", "Direct / None"], metrics: [5] },
        { dimensions: ["2026-12-02", "Google"], metrics: [20] },
      ],
      query: { dimensions: ["time:day", "visit:source"], metrics: ["visitors"] },
    },
  );
  expect(twoDim?.table?.columns).toEqual(["time:day", "visit:source", "visitors"]);
  expect(twoDim?.series).toBeUndefined();
});

test("createAskTools fixes query_goals, query_funnel, query_bots, query_seo, and get_site_metadata usesDuckDb", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u1','u','u@t.test',0,1,1)").run();
    const team = db.createTeam("u1", "T");
    const site = db.createSite("u1", team.id, "tools.test", "Asia/Shanghai");
    // 2026-12-11T02:00:00Z is 2026-12-11 in Asia/Shanghai, but 2026-12-10 in America/Los_Angeles!
    const now = Date.parse("2026-12-11T02:00:00Z");
    const context = { start: Date.parse("2026-12-01T00:00:00Z"), end: Date.parse("2026-12-08T00:00:00Z") };

    const seoQueries: unknown[] = [];
    let seoStatusMock: { connected: boolean; property: string | null } = { connected: true, property: null };
    const services = {
      db,
      analytics: async (path: string) => {
        if (path === "/goals") {
          return [
            { id: "g1", name: "Checkout", kind: "event", value: "Checkout", visitors: 40, events: 45, rate: 4.5, reportingRevenue: { currency: "USD", total: 1200, average: 30 } },
          ];
        }
        if (path === "/funnel") {
          return {
            steps: [
              { name: "Visit", count: 100, rate: 100, continuation: 100, dropped: 0 },
              { name: "Signup", count: 25, rate: 25, continuation: 25, dropped: 75 },
            ],
            medianSeconds: 42,
            p90Seconds: 120,
            pendingSessions: 0,
            counting: "visitors",
            mode: "sequential",
            watermark: null,
          };
        }
        if (path === "/bots") {
          return {
            total: 1,
            events: 99,
            counted: 0,
            hasMore: false,
            rows: [
              { name: "pageview", hostname: "tools.test", pathname: "/", bot: "GPTBot", category: "ai_crawler", detector: "both", events: 99, lastSeen: 1765411200000 },
            ],
          };
        }
        if (path === "/bots/crawls") {
          return {
            requests: 50,
            verified: 45,
            interval: "day",
            series: [],
            bots: [{ bot: "GPTBot", operator: "OpenAI", purpose: "training", requests: 50, verified: 45 }],
            pages: [],
            statuses: [],
          };
        }
        return {};
      },
      google: {
        reportStatus: () => seoStatusMock,
        reportOverview: async (_u: string, _s: string, query: unknown) => {
          seoQueries.push(query);
          return {
            summary: { clicks: 30, impressions: 500, ctr: 0.06, position: 5.2 },
            trend: [
              { keys: ["2026-12-08"], clicks: 10, impressions: 200, ctr: 0.05, position: 5.5 },
              { keys: ["2026-12-09"], clicks: 20, impressions: 300, ctr: 0.067, position: 5.0 },
            ],
            property: "sc-domain:tools.test",
            timezone: "America/Los_Angeles",
          };
        },
        reportBreakdown: async (_u: string, _s: string, query: unknown) => {
          seoQueries.push(query);
          return {
            rows: [
              { keys: ["evumi analytics"], clicks: 18, impressions: 240, ctr: 0.075, position: 3.4 },
            ],
            hasMore: false,
            property: "sc-domain:tools.test",
            timezone: "America/Los_Angeles",
          };
        },
      },
    } as any;

    // Connected WITHOUT selected property -> query_seo must NOT be registered.
    const toolsNoProp = createAskTools({ services, userId: "u1", site, context, signal: new AbortController().signal, maxResultChars: 12000, now });
    expect(toolsNoProp.names).not.toContain("query_seo");
    expect(toolsNoProp.seoConnected).toBe(false);

    // Connected WITH selected property -> query_seo IS registered.
    seoStatusMock = { connected: true, property: "sc-domain:tools.test" };
    const tools = createAskTools({ services, userId: "u1", site, context, signal: new AbortController().signal, maxResultChars: 12000, now });
    expect(tools.names).toContain("query_seo");
    expect(tools.seoConnected).toBe(true);

    // get_site_metadata usesDuckDb depends on whether "properties" is included.
    expect(tools.usesDuckDb("get_site_metadata", { include: ["goals", "segments"] })).toBe(false);
    expect(tools.usesDuckDb("get_site_metadata", { include: ["goals", "properties"] })).toBe(true);

    // query_goals wraps GoalReport[] in { period, goals } and builds table with real columns.
    const goalsOut = await tools.run("query_goals", { date_range: "dashboard" });
    expect(goalsOut.isError).toBe(false);
    const goalsJson = JSON.parse(goalsOut.text);
    expect(Array.isArray(goalsJson.goals)).toBe(true);
    expect(goalsJson["0"]).toBeUndefined();
    expect(goalsOut.view?.table).toMatchObject({
      columns: ["name", "visitors", "events", "rate", "reportingRevenue"],
      rows: [["Checkout", 40, 45, 4.5, "USD 1200"]],
    });

    // query_funnel builds table with real FunnelResult step columns.
    const funnelOut = await tools.run("query_funnel", {
      date_range: "dashboard",
      definition: {
        mode: "sequential",
        counting: "visitors",
        windowMinutes: 30,
        steps: [
          { name: "Visit", kind: "page", value: "/", match: "exact" },
          { name: "Signup", kind: "event", value: "Signup", match: "exact" },
        ],
      },
    });
    expect(funnelOut.isError).toBe(false);
    expect(funnelOut.view?.table).toMatchObject({
      columns: ["name", "count", "rate", "continuation", "dropped"],
      rows: [
        ["Visit", 100, 100, 100, 0],
        ["Signup", 25, 25, 25, 75],
      ],
    });

    // query_bots includes events & lastSeen within MAX_VIEW_COLUMNS; ai_crawlers uses bots columns.
    const botsOut = await tools.run("query_bots", { kind: "bots", date_range: "dashboard" });
    expect(botsOut.view?.table?.columns).toEqual(["bot", "category", "pathname", "events", "lastSeen", "detector"]);
    const crawlsOut = await tools.run("query_bots", { kind: "ai_crawlers", date_range: "dashboard" });
    expect(crawlsOut.view?.table?.columns).toEqual(["bot", "operator", "purpose", "requests", "verified"]);

    // query_seo resolves "yesterday" in America/Los_Angeles (2026-12-09, NOT Asia/Shanghai's 2026-12-10)
    // and extracts trend series + rows table from real GSC shapes.
    const seoOverview = await tools.run("query_seo", { mode: "overview", date_range: "yesterday" });
    expect(seoOverview.isError).toBe(false);
    expect(seoQueries[0]).toMatchObject({ startDate: "2026-12-09", endDate: "2026-12-09" });
    expect(seoOverview.view?.series).toEqual({
      metric: "clicks",
      points: [
        { x: "2026-12-08", y: 10 },
        { x: "2026-12-09", y: 20 },
      ],
    });

    const seoBreakdown = await tools.run("query_seo", { mode: "query", date_range: "yesterday" });
    expect(seoBreakdown.isError).toBe(false);
    expect(seoBreakdown.view?.table).toMatchObject({
      columns: ["query", "clicks", "impressions", "ctr", "position"],
      rows: [["evumi analytics", 18, 240, 0.075, 3.4]],
    });
  } finally {
    db.close();
  }
});

test("runAsk aborts promptly even when an in-flight tool ignores AbortSignal", async () => {
  const controller = new AbortController();
  const provider = scripted([() => use(call("hung", "query_seo", {})), () => say("never")]);
  const started = performance.now();
  setTimeout(() => controller.abort(), 20);
  const { events } = await run(provider, {
    signal: controller.signal,
    tools: {
      specs: [{ name: "query_seo", description: "seo", inputSchema: { type: "object" } }],
      usesDuckDb: () => false,
      // Deliberately never resolves or rejects (simulating an unabortable external call).
      run: () => new Promise(() => {}),
    },
  });
  expect(performance.now() - started).toBeLessThan(500);
  expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_aborted" });
});
