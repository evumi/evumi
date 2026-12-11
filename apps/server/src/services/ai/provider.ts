import { AI_DEFAULT_ANTHROPIC_BASE_URL, type AiConfig } from "@evumi/shared/ai";

/** A tool the model may call: a name, a description and a JSON Schema for its arguments. */
export type AiToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
export type AiToolCall = { id: string; name: string; input: unknown; /** Set when the model's arguments were not valid JSON. */ invalid?: string };
export type AiToolResult = { id: string; name: string; text: string; isError: boolean };
export type AiMessage =
  | { role: "user"; text: string }
  /** `raw` is whatever the provider adapter needs to replay this turn verbatim (for example thinking blocks). */
  | { role: "assistant"; text: string; toolCalls: AiToolCall[]; raw?: unknown }
  | { role: "tool"; results: AiToolResult[] };
export type AiStop = "end" | "tool_use" | "length" | "refusal";
export type AiStreamEvent =
  | { type: "text"; delta: string }
  | { type: "done"; text: string; toolCalls: AiToolCall[]; stop: AiStop; raw?: unknown };
export type AiRequest = { system: string; messages: AiMessage[]; tools: AiToolSpec[]; signal: AbortSignal };
export interface AiProvider {
  readonly kind: AiConfig["provider"];
  readonly model: string;
  stream(request: AiRequest): AsyncGenerator<AiStreamEvent>;
}

export type AiProviderErrorKind = "auth" | "rate_limit" | "bad_request" | "unavailable" | "protocol";
/** A failure of the provider call. The message never carries provider text: it may echo the prompt. */
export class AiProviderError extends Error {
  constructor(public kind: AiProviderErrorKind, public status: number | null, message: string) {
    super(message);
  }
}
function statusError(status: number) {
  const kind: AiProviderErrorKind = status === 401 || status === 403 ? "auth" : status === 429 ? "rate_limit" : status >= 500 ? "unavailable" : "bad_request";
  return new AiProviderError(kind, status, `The AI provider answered with HTTP ${status}`);
}

const MAX_EVENT_BYTES = 4 * 1024 * 1024;
/** Server-sent events from a response body: `event` and the joined `data` lines of each message. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > MAX_EVENT_BYTES) throw new AiProviderError("protocol", null, "The AI provider sent an oversized event");
      buffer = buffer.replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event: string | undefined;
        const data: string[] = [];
        for (const line of raw.split("\n")) {
          if (!line || line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const text = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = text;
          else if (field === "data") data.push(text);
        }
        if (data.length) yield { event, data: data.join("\n") };
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const data = buffer.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, ""));
      if (data.length) yield { data: data.join("\n") };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseJson(text: string): unknown | undefined {
  try { return JSON.parse(text); } catch { return undefined; }
}
function parseArguments(text: string): { input: unknown; invalid?: string } {
  if (!text.trim()) return { input: {} };
  const parsed = parseJson(text);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? { input: parsed } : { input: {}, invalid: "Tool arguments were not a valid JSON object" };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;
async function post(fetchImpl: Fetch, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", ...headers }, body: JSON.stringify(body), signal, redirect: "error" });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new AiProviderError("unavailable", null, "The AI provider could not be reached");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw statusError(response.status);
  }
  if (!response.body) throw new AiProviderError("protocol", null, "The AI provider sent no response body");
  return response.body;
}

/* ---------------------------------- Anthropic Messages API ---------------------------------- */

type AnthropicBlock = Record<string, unknown> & { type: string };
const ANTHROPIC_MAX_TOKENS = 16000;

class AnthropicProvider implements AiProvider {
  readonly kind = "anthropic" as const;
  constructor(private config: AiConfig, private fetchImpl: Fetch) {}
  get model() { return this.config.model; }

  private messages(messages: AiMessage[]) {
    return messages.map(message => {
      if (message.role === "user") return { role: "user", content: message.text };
      if (message.role === "tool")
        return { role: "user", content: message.results.map(r => ({ type: "tool_result", tool_use_id: r.id, content: r.text, ...(r.isError ? { is_error: true } : {}) })) };
      // Thinking blocks must come back unchanged, so the turn is replayed from the blocks the model produced.
      if (Array.isArray(message.raw)) return { role: "assistant", content: message.raw };
      return {
        role: "assistant",
        content: [
          ...(message.text ? [{ type: "text", text: message.text }] : []),
          ...message.toolCalls.map(c => ({ type: "tool_use", id: c.id, name: c.name, input: c.input })),
        ],
      };
    });
  }

  async *stream({ system, messages, tools, signal }: AiRequest): AsyncGenerator<AiStreamEvent> {
    // The default endpoint accepts incremental tool-input streaming; a gateway in front may not.
    const eager = this.config.baseUrl === AI_DEFAULT_ANTHROPIC_BASE_URL;
    const body = await post(this.fetchImpl, `${this.config.baseUrl}/v1/messages`, {
      "x-api-key": this.config.apiKey ?? "", "anthropic-version": "2023-06-01",
    }, {
      model: this.config.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      stream: true,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: this.messages(messages),
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema, ...(eager ? { eager_input_streaming: true } : {}) })),
    }, signal);

    const blocks: AnthropicBlock[] = [], partial = new Map<number, string>();
    let stop: string | null = null, finished = false, text = "";
    for await (const { event, data } of sseEvents(body)) {
      const payload = parseJson(data) as Record<string, any> | undefined;
      if (!payload) continue;
      const type = event ?? payload.type;
      if (type === "error") {
        const kind = payload.error?.type;
        throw new AiProviderError(kind === "rate_limit_error" ? "rate_limit" : kind === "authentication_error" || kind === "permission_error" ? "auth" : kind === "invalid_request_error" ? "bad_request" : "unavailable", null, "The AI provider reported an error");
      } else if (type === "content_block_start") {
        blocks[payload.index] = { ...payload.content_block };
        if (payload.content_block?.type === "tool_use") partial.set(payload.index, "");
      } else if (type === "content_block_delta") {
        const block = blocks[payload.index], delta = payload.delta;
        if (!block || !delta) continue;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          block.text = String(block.text ?? "") + delta.text;
          text += delta.text;
          yield { type: "text", delta: delta.text };
        } else if (delta.type === "input_json_delta") partial.set(payload.index, (partial.get(payload.index) ?? "") + String(delta.partial_json ?? ""));
        else if (delta.type === "thinking_delta") block.thinking = String(block.thinking ?? "") + String(delta.thinking ?? "");
        else if (delta.type === "signature_delta") block.signature = String(block.signature ?? "") + String(delta.signature ?? "");
      } else if (type === "message_delta") {
        if (payload.delta?.stop_reason) stop = payload.delta.stop_reason;
      } else if (type === "message_stop") finished = true;
    }
    if (!finished) throw new AiProviderError("protocol", null, "The AI provider ended the answer early");

    const toolCalls: AiToolCall[] = [];
    blocks.forEach((block, index) => {
      if (!block || block.type !== "tool_use") return;
      const parsed = parseArguments(partial.get(index) ?? "");
      block.input = parsed.input;
      toolCalls.push({ id: String(block.id), name: String(block.name), input: parsed.input, ...(parsed.invalid ? { invalid: parsed.invalid } : {}) });
    });
    yield {
      type: "done", text, toolCalls, raw: blocks.filter(Boolean),
      stop: stop === "refusal" ? "refusal" : stop === "max_tokens" ? "length" : toolCalls.length && stop === "tool_use" ? "tool_use" : "end",
    };
  }
}

/* ------------------------------ OpenAI-compatible chat completions ------------------------------ */

class OpenAiCompatibleProvider implements AiProvider {
  readonly kind = "openai-compatible" as const;
  constructor(private config: AiConfig, private fetchImpl: Fetch) {}
  get model() { return this.config.model; }

  private messages(system: string, messages: AiMessage[]) {
    const out: Record<string, unknown>[] = [{ role: "system", content: system }];
    for (const message of messages) {
      if (message.role === "user") out.push({ role: "user", content: message.text });
      else if (message.role === "tool") for (const r of message.results) out.push({ role: "tool", tool_call_id: r.id, content: r.text });
      else out.push({
        role: "assistant", content: message.text || null,
        ...(message.toolCalls.length ? { tool_calls: message.toolCalls.map(c => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) } : {}),
      });
    }
    return out;
  }

  async *stream({ system, messages, tools, signal }: AiRequest): AsyncGenerator<AiStreamEvent> {
    const body = await post(this.fetchImpl, `${this.config.baseUrl}/chat/completions`,
      this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}, {
        model: this.config.model,
        stream: true,
        messages: this.messages(system, messages),
        tools: tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      }, signal);
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let text = "", finish: string | null = null, done = false;
    for await (const { data } of sseEvents(body)) {
      if (data.trim() === "[DONE]") { done = true; break; }
      const payload = parseJson(data) as Record<string, any> | undefined;
      if (!payload) continue;
      if (payload.error) throw new AiProviderError("unavailable", null, "The AI provider reported an error");
      const choice = payload.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) { text += delta.content; yield { type: "text", delta: delta.content }; }
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = Number.isInteger(call.index) ? call.index : calls.size;
        const entry = calls.get(index) ?? { id: "", name: "", args: "" };
        if (call.id) entry.id = String(call.id);
        if (call.function?.name) entry.name += String(call.function.name);
        if (typeof call.function?.arguments === "string") entry.args += call.function.arguments;
        calls.set(index, entry);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    // Some servers close the stream after the finish reason without sending [DONE].
    if (!done && !finish) throw new AiProviderError("protocol", null, "The AI provider ended the answer early");
    const toolCalls: AiToolCall[] = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([index, c]) => {
      const parsed = parseArguments(c.args);
      return { id: c.id || `call_${index}`, name: c.name, input: parsed.input, ...(parsed.invalid ? { invalid: parsed.invalid } : {}) };
    });
    yield {
      type: "done", text, toolCalls,
      stop: finish === "length" ? "length" : finish === "content_filter" ? "refusal" : toolCalls.length ? "tool_use" : "end",
    };
  }
}

export function createAiProvider(config: AiConfig, fetchImpl: Fetch = fetch): AiProvider {
  return config.provider === "anthropic" ? new AnthropicProvider(config, fetchImpl) : new OpenAiCompatibleProvider(config, fetchImpl);
}
