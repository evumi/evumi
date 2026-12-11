import { afterEach, expect, test } from "bun:test";
import { AI_DEFAULT_ANTHROPIC_BASE_URL, type AiConfig } from "@evumi/shared/ai";
import { anthropicTurn, openAiTurn, startFakeProvider } from "./fake-provider";
import { AiProviderError, createAiProvider, sseEvents, type AiStreamEvent } from "./provider";

const stops: (() => void)[] = [];
afterEach(() => {
  while (stops.length) stops.pop()!();
});
const fake = (script: Parameters<typeof startFakeProvider>[0]) => {
  const f = startFakeProvider(script);
  stops.push(f.stop);
  return f;
};
const config = (over: Partial<AiConfig>): AiConfig => ({
  provider: "anthropic",
  apiKey: "key-1",
  model: "claude-opus-5-5",
  baseUrl: "http://127.0.0.1:1",
  maxToolCalls: 8,
  userDailyRequests: 0,
  timeoutMs: 60000,
  ...over,
});
const tools = [
  { name: "get_site_overview", description: "Overview", inputSchema: { type: "object", properties: { mode: { type: "string" } } } },
  { name: "query_analytics", description: "Query", inputSchema: { type: "object", properties: { metrics: { type: "array" } } } },
];
async function collect(stream: AsyncGenerator<AiStreamEvent>) {
  const events: AiStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return {
    events,
    text: events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join(""),
    done: events.at(-1) as Extract<AiStreamEvent, { type: "done" }>,
  };
}
const signal = () => new AbortController().signal;

test("sseEvents parses split chunks, split CRLF across chunks, comments, and trailing EOF data", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const part of [": keepalive\r\nevent: a\r", "\ndata: {\"x\":1}\r\n\r\ndata: one\ndata: two\n\n", "data: tail"]) {
        c.enqueue(new TextEncoder().encode(part));
      }
      c.close();
    },
  });
  const out = [];
  for await (const e of sseEvents(body)) out.push(e);
  expect(out).toEqual([
    { event: "a", data: '{"x":1}' },
    { event: undefined, data: "one\ntwo" },
    { event: undefined, data: "tail" },
  ]);
});

test("anthropic: 3-breakpoint prompt caching, usage metrics, thinking replay, tool_choice none, pre-populated input and JSON repair", async () => {
  const f = fake((_r, turn) =>
    turn === 0
      ? anthropicTurn(
          {
            thinking: true,
            text: "Looking",
            tools: [
              { id: "toolu_1", name: "get_site_overview", input: '{"mode":"trend"}}</invoke>' },
              { id: "toolu_2", name: "query_analytics", input: { metrics: ["visitors"] }, prePopulated: true },
            ],
            usage: { input_tokens: 120, output_tokens: 35, cache_read_input_tokens: 80, cache_creation_input_tokens: 40 },
          },
          11,
        )
      : anthropicTurn({ text: "Done.", usage: { input_tokens: 50, output_tokens: 12, cache_read_input_tokens: 160 } }),
  );
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const first = await collect(provider.stream({ system: "SYS", messages: [{ role: "user", text: "hi" }], tools, signal: signal() }));
  expect(first.text).toBe("Looking");
  expect(first.done).toMatchObject({
    stop: "tool_use",
    usage: { promptTokens: 120, completionTokens: 35, cacheReadTokens: 80, cacheWriteTokens: 40 },
    toolCalls: [
      { id: "toolu_1", name: "get_site_overview", input: { mode: "trend" }, repaired: true },
      { id: "toolu_2", name: "query_analytics", input: { metrics: ["visitors"] } },
    ],
  });
  const req0 = f.requests[0]!;
  expect(req0.path).toBe("/v1/messages");
  expect(req0.headers.get("anthropic-version")).toBeTruthy();
  // Breakpoint 1: system
  expect(req0.body.system[0].cache_control).toEqual({ type: "ephemeral" });
  // Breakpoint 2: last tool only
  expect(req0.body.tools[0].cache_control).toBeUndefined();
  expect(req0.body.tools[1].cache_control).toEqual({ type: "ephemeral" });
  // Breakpoint 3: trailing user turn
  expect(req0.body.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
  expect(req0.body.tool_choice).toBeUndefined();

  // Turn 2 with toolChoice: "none" retains tools for cache hit & sets tool_choice.type="none".
  const second = await collect(
    provider.stream({
      system: "SYS",
      tools,
      toolChoice: "none",
      signal: signal(),
      messages: [
        { role: "user", text: "hi" },
        { role: "assistant", text: first.done.text, toolCalls: first.done.toolCalls, raw: first.done.raw },
        {
          role: "tool",
          results: [
            { id: "toolu_1", name: "get_site_overview", text: '{"visitors":3}', isError: true },
            { id: "toolu_2", name: "query_analytics", text: '{"results":[]}', isError: false },
          ],
        },
      ],
    }),
  );
  expect(second.text).toBe("Done.");
  const req1 = f.requests[1]!.body;
  expect(req1.tool_choice).toEqual({ type: "none" });
  expect(req1.tools).toHaveLength(2);
  expect(req1.messages[1].content[0]).toMatchObject({ type: "thinking", signature: "sig-abc" });
  expect(req1.messages[2].content[1]).toMatchObject({
    type: "tool_result",
    tool_use_id: "toolu_2",
    cache_control: { type: "ephemeral" },
  });
});

test("anthropic: retries transient 429/503 before first token with Retry-After, never exposes upstream error text", async () => {
  let attempts = 0;
  const f = fake(() => {
    attempts++;
    if (attempts === 1) return new Response("secret prompt echo", { status: 429, headers: { "retry-after": "0" } });
    if (attempts === 2) return new Response("overloaded", { status: 503 });
    return anthropicTurn({ text: "Recovered." });
  });
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const res = await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect(res.text).toBe("Recovered.");
  expect(res.done.retries).toBe(2);
  expect(attempts).toBe(3);

  const authFail = fake(() => new Response("secret prompt echo", { status: 401 }));
  const badProvider = createAiProvider(config({ baseUrl: authFail.url }));
  try {
    await collect(badProvider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
    throw new Error("should fail");
  } catch (error) {
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).kind).toBe("auth");
    expect((error as Error).message).not.toContain("secret");
  }
  // Auth errors are never retried.
  expect(authFail.requests).toHaveLength(1);
});

test("anthropic: unrepairable JSON is flagged, refusal/max_tokens map to stops, cut stream is protocol error", async () => {
  const f = fake((_r, turn) =>
    [
      anthropicTurn({ tools: [{ id: "t1", name: "get_site_overview", input: '{"mode":' }] }),
      anthropicTurn({ text: "no", stop: "refusal" }),
      anthropicTurn({ text: "long", stop: "max_tokens" }),
      anthropicTurn({ text: "cut", omitStop: true }),
    ][turn]!,
  );
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const ask = () => collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect((await ask()).done.toolCalls[0]).toMatchObject({ name: "get_site_overview", input: {}, invalid: expect.any(String) });
  expect((await ask()).done.stop).toBe("refusal");
  expect((await ask()).done.stop).toBe("length");
  await expect(ask()).rejects.toMatchObject({ kind: "protocol" });
});

test("openai-compatible: usage, refusal delta, omitted call.index, keyless mode, stream_options & tool_choice fallback", async () => {
  const f = fake((req, turn) => {
    // Reject stream_options on turn 0 to test automatic downgrade.
    if (turn === 0 && req.body.stream_options) return new Response("stream_options unsupported", { status: 400 });
    if (turn === 1) {
      return openAiTurn(
        {
          reasoning: "thinking step",
          text: "Checking",
          tools: [
            { id: "call_9", name: "get_site_overview", args: '{"mode":"trend"}}', omitIndex: true },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 15, cached_tokens: 20 },
        },
        9,
      );
    }
    if (turn === 2 && req.body.tool_choice === "none") return new Response("tool_choice none unsupported", { status: 400 });
    if (turn === 3) return openAiTurn({ text: "Answer" });
    return openAiTurn({ refusal: "Cannot comply." });
  });
  const provider = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: `${f.url}/v1`, apiKey: null }));
  const first = await collect(provider.stream({ system: "SYS", messages: [{ role: "user", text: "hi" }], tools, signal: signal() }));
  expect(first.text).toBe("Checking");
  expect(first.done.toolCalls).toEqual([{ id: "call_9", name: "get_site_overview", input: { mode: "trend" }, repaired: true }]);
  expect(first.done.usage).toEqual({ promptTokens: 40, completionTokens: 15, cacheReadTokens: 20, cacheWriteTokens: 0 });
  expect(f.requests[0]!.headers.get("authorization")).toBeNull();
  expect(f.requests[1]!.body.stream_options).toBeUndefined();

  // Synthesis turn downgrades tool_choice: "none" cleanly to omitting tools.
  const second = await collect(
    provider.stream({
      system: "SYS",
      tools,
      toolChoice: "none",
      signal: signal(),
      messages: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "Checking", toolCalls: first.done.toolCalls, raw: first.done.raw },
        { role: "tool", results: [{ id: "call_9", name: "get_site_overview", text: "r1", isError: false }] },
      ],
    }),
  );
  expect(second.text).toBe("Answer");
  expect(f.requests[3]!.body.tools).toBeUndefined();
  expect(f.requests[3]!.body.tool_choice).toBeUndefined();
  expect(f.requests[3]!.body.messages[2].reasoning_content).toBe("thinking step");

  // delta.refusal maps to stop: "refusal"
  const refused = await collect(provider.stream({ system: "SYS", messages: [{ role: "user", text: "x" }], tools: [], signal: signal() }));
  expect(refused.done.stop).toBe("refusal");
  // Empty tools array is never sent to OpenAI-compatible servers.
  expect(f.requests[4]!.body.tools).toBeUndefined();
});

test("aborting the signal stops a stream that is still open", async () => {
  const f = fake(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await expect(collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: controller.signal }))).rejects.toThrow();
});

test("anthropic: mid-stream SSE errors classify real inner error type and do not retry bad_request or auth", async () => {
  const sseError = (innerType: string) =>
    new Response(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: innerType, message: "secret upstream" } })}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });

  const invalidReq = fake(() => sseError("invalid_request_error"));
  const pInvalid = createAiProvider(config({ baseUrl: invalidReq.url }));
  await expect(
    collect(pInvalid.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() })),
  ).rejects.toMatchObject({ kind: "bad_request" });
  expect(invalidReq.requests).toHaveLength(1);

  const authErr = fake(() => sseError("authentication_error"));
  const pAuth = createAiProvider(config({ baseUrl: authErr.url }));
  await expect(
    collect(pAuth.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() })),
  ).rejects.toMatchObject({ kind: "auth" });
  expect(authErr.requests).toHaveLength(1);

  let rateAttempts = 0;
  const rateErr = fake(() => {
    rateAttempts++;
    return rateAttempts === 1 ? sseError("rate_limit_error") : anthropicTurn({ text: "Recovered after rate limit" });
  });
  const pRate = createAiProvider(config({ baseUrl: rateErr.url }));
  const rateRes = await collect(pRate.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect(rateRes.text).toBe("Recovered after rate limit");
  expect(rateRes.done.retries).toBe(1);

  const rateAlways = fake(() => sseError("rate_limit_error"));
  const pRateAlways = createAiProvider(config({ baseUrl: rateAlways.url }));
  await expect(
    collect(pRateAlways.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() })),
  ).rejects.toMatchObject({ kind: "rate_limit" });
  expect(rateAlways.requests).toHaveLength(3);

  let overloadedAttempts = 0;
  const overloaded = fake(() => {
    overloadedAttempts++;
    return overloadedAttempts === 1 ? sseError("overloaded_error") : anthropicTurn({ text: "Back online" });
  });
  const pOverloaded = createAiProvider(config({ baseUrl: overloaded.url }));
  const overloadedRes = await collect(pOverloaded.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect(overloadedRes.text).toBe("Back online");
  expect(overloadedRes.done.retries).toBe(1);
});

test("anthropic: preserves pre-populated tool_use.input when empty partial_json delta arrives", async () => {
  const f = fake(() =>
    anthropicTurn({
      tools: [{ id: "toolu_empty_delta", name: "query_analytics", input: { metrics: ["visitors"] }, prePopulated: true, emptyPartialDelta: true }],
    }),
  );
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const res = await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect(res.done.toolCalls).toEqual([{ id: "toolu_empty_delta", name: "query_analytics", input: { metrics: ["visitors"] } }]);
});

test("anthropic: omits dangerous browser header in server runtime, preserves official vs gateway headers, and survives DOM test shim", async () => {
  const f = fake(() => anthropicTurn({ text: "ok" }));
  const customProvider = createAiProvider(config({ baseUrl: f.url, apiKey: "sk-test" }));
  await collect(customProvider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  const gwHeaders = f.requests[0]!.headers;
  expect(gwHeaders.get("anthropic-dangerous-direct-browser-access")).toBeNull();
  expect(gwHeaders.get("authorization")).toBe("Bearer sk-test");
  expect(gwHeaders.get("x-api-key")).toBe("sk-test");

  let officialHeaders: Headers | null = null;
  const officialProvider = createAiProvider(
    config({ baseUrl: AI_DEFAULT_ANTHROPIC_BASE_URL, apiKey: "sk-official" }),
    async (_input, init) => {
      officialHeaders = new Headers(init?.headers);
      return anthropicTurn({ text: "official" });
    },
  );
  await collect(officialProvider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect(officialHeaders!.get("anthropic-dangerous-direct-browser-access")).toBeNull();
  expect(officialHeaders!.get("authorization")).toBe("Bearer sk-official");
  expect(officialHeaders!.get("x-api-key")).toBeNull();
  expect(officialHeaders!.get("anthropic-version")).toBeTruthy();

  // Simulated DOM-polluted server test environment: constructor still works for both providers.
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  try {
    g.window = { document: {} };
    g.document = {};
    expect(() => createAiProvider(config({ baseUrl: f.url }))).not.toThrow();
    expect(() => createAiProvider(config({ provider: "openai-compatible", baseUrl: `${f.url}/v1`, model: "gpt-x" }))).not.toThrow();
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

test("openai-compatible: truncated stream without finish_reason throws protocol error and mid-stream abort throws abort error", async () => {
  const truncated = fake(() => openAiTurn({ text: "Half answer", omitFinish: true, omitDone: true }));
  const pTrunc = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: `${truncated.url}/v1` }));
  await expect(
    collect(pTrunc.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() })),
  ).rejects.toMatchObject({ kind: "protocol" });

  const slowAbort = fake(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Partial " } }] })}\n\n`,
              ),
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const pAbort = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: `${slowAbort.url}/v1` }));
  const controller = new AbortController();
  const seen: AiStreamEvent[] = [];
  let caught: unknown;
  try {
    for await (const ev of pAbort.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: controller.signal })) {
      seen.push(ev);
      controller.abort(new DOMException("Stopped", "AbortError"));
    }
  } catch (err) {
    caught = err;
  }
  expect(seen.some((e) => e.type === "done")).toBe(false);
  expect(caught).toBeDefined();
});

test("openai-compatible: unrelated 400 does not poison singleton capability flags, and tool_choice downgrade preserves stream_options", async () => {
  let rejectAll = true;
  const f = fake((req) => {
    if (rejectAll) return new Response("context too long", { status: 400 });
    if (req.body.tool_choice === "none") return new Response("tool_choice none unsupported", { status: 400 });
    return openAiTurn({ text: "ok" });
  });
  const provider = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: `${f.url}/v1` }));

  // First call hits unrelated 400 across retries; capability flags must stay intact.
  await expect(
    collect(provider.stream({ system: "s", messages: [{ role: "user", text: "bad" }], tools, toolChoice: "none", signal: signal() })),
  ).rejects.toMatchObject({ kind: "bad_request", status: 400 });

  rejectAll = false;
  const before = f.requests.length;
  // Next call should STILL send stream_options, and downgrade only tool_choice: "none" while keeping stream_options!
  const res = await collect(
    provider.stream({ system: "s", messages: [{ role: "user", text: "good" }], tools, toolChoice: "none", signal: signal() }),
  );
  expect(res.text).toBe("ok");
  expect(f.requests[before]!.body.stream_options).toEqual({ include_usage: true });
  expect(f.requests[before]!.body.tool_choice).toBe("none");
  // The successful retry kept stream_options and omitted tool_choice/tools.
  const succeeded = f.requests.at(-1)!.body;
  expect(succeeded.stream_options).toEqual({ include_usage: true });
  expect(succeeded.tool_choice).toBeUndefined();
  expect(succeeded.tools).toBeUndefined();

  // Subsequent normal call still includes stream_options.
  const nextBefore = f.requests.length;
  await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "again" }], tools, signal: signal() }));
  expect(f.requests[nextBefore]!.body.stream_options).toEqual({ include_usage: true });
});

test("openai-compatible: fallback tool call IDs are unique across rounds and repeated call.id without index merges cleanly", async () => {
  const f = fake((_r, turn) => {
    if (turn === 0) return openAiTurn({ tools: [{ name: "get_site_overview", args: '{"mode":"totals"}' }] });
    if (turn === 1) return openAiTurn({ tools: [{ name: "get_site_overview", args: '{"mode":"trend"}' }] });
    return openAiTurn({
      tools: [
        { id: "call_rep", name: "query_analytics", args: '{"metrics":["visitors"]}', omitIndex: true, repeatId: true, repeatName: true },
      ],
    });
  });
  const provider = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: `${f.url}/v1` }));
  const r0 = await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "1" }], tools, signal: signal() }));
  const r1 = await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "2" }], tools, signal: signal() }));
  expect(r0.done.toolCalls[0]!.id).not.toBe(r1.done.toolCalls[0]!.id);

  const r2 = await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "3" }], tools, signal: signal() }));
  expect(r2.done.toolCalls).toEqual([
    { id: "call_rep", name: "query_analytics", input: { metrics: ["visitors"] } },
  ]);
});
