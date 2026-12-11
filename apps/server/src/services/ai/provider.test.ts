import { afterEach, expect, test } from "bun:test";
import type { AiConfig } from "@evumi/shared/ai";
import { anthropicTurn, openAiTurn, startFakeProvider } from "./fake-provider";
import { AiProviderError, createAiProvider, sseEvents, type AiStreamEvent } from "./provider";

const stops: (() => void)[] = [];
afterEach(() => { while (stops.length) stops.pop()!(); });
const fake = (script: Parameters<typeof startFakeProvider>[0]) => { const f = startFakeProvider(script); stops.push(f.stop); return f; };
const config = (over: Partial<AiConfig>): AiConfig => ({ provider: "anthropic", apiKey: "key-1", model: "claude-opus-5-5", baseUrl: "http://127.0.0.1:1", maxToolCalls: 8, userDailyRequests: 0, timeoutMs: 60000, ...over });
const tools = [{ name: "query_overview", description: "Overview", inputSchema: { type: "object", properties: { start: { type: "number" } } } }];
async function collect(stream: AsyncGenerator<AiStreamEvent>) {
  const events: AiStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, text: events.filter(e => e.type === "text").map(e => (e as { delta: string }).delta).join(""), done: events.at(-1) as Extract<AiStreamEvent, { type: "done" }> };
}
const signal = () => new AbortController().signal;

test("sseEvents parses events split across chunks, CRLF and comments", async () => {
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const part of [": ping\r\nevent: a\r\nda", "ta: {\"x\":1}\r\n\r\ndata: one\ndata: two\n\n", "data: tail"]) c.enqueue(new TextEncoder().encode(part)); c.close(); } });
  const out = []; for await (const e of sseEvents(body)) out.push(e);
  expect(out).toEqual([{ event: "a", data: '{"x":1}' }, { event: undefined, data: "one\ntwo" }, { event: undefined, data: "tail" }]);
});

test("anthropic: streams text, assembles tool input across deltas, replays thinking blocks, sends the documented request", async () => {
  const f = fake((_r, turn) => turn === 0
    ? anthropicTurn({ thinking: true, text: "Looking", tools: [{ id: "toolu_1", name: "query_overview", input: { start: 5 } }] }, 11)
    : anthropicTurn({ text: "Done." }));
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const first = await collect(provider.stream({ system: "SYS", messages: [{ role: "user", text: "hi" }], tools, signal: signal() }));
  expect(first.text).toBe("Looking");
  expect(first.done).toMatchObject({ stop: "tool_use", toolCalls: [{ id: "toolu_1", name: "query_overview", input: { start: 5 } }] });
  const request = f.requests[0]!;
  expect(request.path).toBe("/v1/messages");
  expect(request.headers.get("x-api-key")).toBe("key-1");
  expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
  expect(request.body).toMatchObject({ model: "claude-opus-5-5", stream: true, system: [{ type: "text", text: "SYS" }], messages: [{ role: "user", content: "hi" }], tools: [{ name: "query_overview", input_schema: tools[0]!.inputSchema }] });
  expect(request.body.thinking).toBeUndefined();
  expect(request.body.tool_choice).toBeUndefined();

  const second = await collect(provider.stream({
    system: "SYS", tools, signal: signal(),
    messages: [{ role: "user", text: "hi" }, { role: "assistant", text: first.done.text, toolCalls: first.done.toolCalls, raw: first.done.raw }, { role: "tool", results: [{ id: "toolu_1", name: "query_overview", text: "{\"visitors\":3}", isError: true }] }],
  }));
  expect(second.text).toBe("Done.");
  const replay = f.requests[1]!.body.messages;
  expect(replay[1].content[0]).toMatchObject({ type: "thinking", signature: "sig-abc" });
  expect(replay[1].content.at(-1)).toMatchObject({ type: "tool_use", id: "toolu_1", input: { start: 5 } });
  expect(replay[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "{\"visitors\":3}", is_error: true }] });
});

test("anthropic: invalid tool JSON is flagged, refusal and max_tokens map to stops, a cut stream is a protocol error", async () => {
  const f = fake((_r, turn) => [
    anthropicTurn({ tools: [{ id: "t1", name: "query_overview", input: "{\"start\":" }] }),
    anthropicTurn({ text: "no", stop: "refusal" }),
    anthropicTurn({ text: "long", stop: "max_tokens" }),
    anthropicTurn({ text: "cut", omitStop: true }),
  ][turn]!);
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const ask = () => collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect((await ask()).done.toolCalls[0]).toMatchObject({ name: "query_overview", input: {}, invalid: expect.any(String) });
  expect((await ask()).done.stop).toBe("refusal");
  expect((await ask()).done.stop).toBe("length");
  await expect(ask()).rejects.toMatchObject({ kind: "protocol" });
});

test("anthropic: HTTP errors keep provider text out of the message and classify the failure", async () => {
  const f = fake((_r, turn) => new Response("secret prompt echo", { status: [401, 429, 500, 400][turn]! }));
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const kinds: string[] = [];
  for (let i = 0; i < 4; i++) {
    try { await collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() })); } catch (error) {
      expect(error).toBeInstanceOf(AiProviderError);
      expect((error as Error).message).not.toContain("secret");
      kinds.push((error as AiProviderError).kind);
    }
  }
  expect(kinds).toEqual(["auth", "rate_limit", "unavailable", "bad_request"]);
  const down = createAiProvider(config({ baseUrl: "http://127.0.0.1:1" }));
  await expect(collect(down.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }))).rejects.toMatchObject({ kind: "unavailable" });
});

test("openai-compatible: streams text and tool calls, sends a bearer key, replays tool results", async () => {
  const f = fake((_r, turn) => turn === 0
    ? openAiTurn({ text: "Checking", tools: [{ id: "call_9", name: "query_overview", args: "{\"start\":7}" }, { name: "query_overview", args: "" }] }, 9)
    : openAiTurn({ text: "Answer" }));
  const provider = createAiProvider(config({ provider: "openai-compatible", model: "gpt-x", baseUrl: f.url + "/v1", apiKey: "oa-key" }));
  const first = await collect(provider.stream({ system: "SYS", messages: [{ role: "user", text: "hi" }], tools, signal: signal() }));
  expect(first.text).toBe("Checking");
  expect(first.done.stop).toBe("tool_use");
  expect(first.done.toolCalls).toEqual([{ id: "call_9", name: "query_overview", input: { start: 7 } }, { id: "call_1", name: "query_overview", input: {} }]);
  const request = f.requests[0]!;
  expect(request.path).toBe("/v1/chat/completions");
  expect(request.headers.get("authorization")).toBe("Bearer oa-key");
  expect(request.body).toMatchObject({ model: "gpt-x", stream: true, messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "query_overview", parameters: tools[0]!.inputSchema } }] });

  const second = await collect(provider.stream({
    system: "SYS", tools, signal: signal(),
    messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "Checking", toolCalls: first.done.toolCalls }, { role: "tool", results: [{ id: "call_9", name: "query_overview", text: "r1", isError: false }, { id: "call_1", name: "query_overview", text: "r2", isError: false }] }],
  }));
  expect(second.text).toBe("Answer");
  const sent = f.requests[1]!.body.messages;
  expect(sent[2].tool_calls[0]).toEqual({ id: "call_9", type: "function", function: { name: "query_overview", arguments: "{\"start\":7}" } });
  expect(sent.slice(3)).toEqual([{ role: "tool", tool_call_id: "call_9", content: "r1" }, { role: "tool", tool_call_id: "call_1", content: "r2" }]);
});

test("openai-compatible: no key sends no authorization, finish reasons map, HTTP errors classify", async () => {
  const f = fake((_r, turn) => turn === 0 ? openAiTurn({ text: "x", finish: "length" }) : turn === 1 ? openAiTurn({ text: "x", finish: "content_filter" }) : new Response("nope", { status: 503 }));
  const provider = createAiProvider(config({ provider: "openai-compatible", model: "m", baseUrl: f.url + "/v1", apiKey: null }));
  const ask = () => collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: signal() }));
  expect((await ask()).done.stop).toBe("length");
  expect((await ask()).done.stop).toBe("refusal");
  expect(f.requests[0]!.headers.get("authorization")).toBeNull();
  await expect(ask()).rejects.toMatchObject({ kind: "unavailable", status: 503 });
});

test("aborting the signal stops a stream that is still open", async () => {
  const f = fake(() => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n")); } }), { headers: { "content-type": "text/event-stream" } }));
  const provider = createAiProvider(config({ baseUrl: f.url }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await expect(collect(provider.stream({ system: "s", messages: [{ role: "user", text: "q" }], tools, signal: controller.signal }))).rejects.toThrow();
});
