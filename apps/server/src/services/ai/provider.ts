import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { AI_DEFAULT_ANTHROPIC_BASE_URL, type AiConfig } from "@evumi/shared/ai";
import { repairToolCallArgs } from "./repair";

/** A tool the model may call: a name, a description and a JSON Schema for its arguments. */
export type AiToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
export type AiToolCall = {
  id: string;
  name: string;
  input: unknown;
  /** Set when the model's arguments were not valid JSON even after trailing-junk repair. */
  invalid?: string;
  /** True when malformed trailing-junk JSON was repaired automatically. */
  repaired?: boolean;
};
export type AiToolResult = { id: string; name: string; text: string; isError: boolean };
export type AiMessage =
  | { role: "user"; text: string }
  /** `raw` is whatever the provider adapter needs to replay this turn verbatim (for example thinking blocks). */
  | { role: "assistant"; text: string; toolCalls: AiToolCall[]; raw?: unknown }
  | { role: "tool"; results: AiToolResult[] };
export type AiStop = "end" | "tool_use" | "length" | "refusal";
export type AiUsage = {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};
export type AiStreamEvent =
  | { type: "text"; delta: string }
  | {
      type: "done";
      text: string;
      toolCalls: AiToolCall[];
      stop: AiStop;
      usage?: AiUsage;
      raw?: unknown;
      retries?: number;
    };
export type AiRequest = {
  system: string;
  messages: AiMessage[];
  tools: AiToolSpec[];
  toolChoice?: "auto" | "none";
  signal: AbortSignal;
};
export interface AiProvider {
  readonly kind: AiConfig["provider"];
  readonly model: string;
  stream(request: AiRequest): AsyncGenerator<AiStreamEvent>;
}

export type AiProviderErrorKind = "auth" | "rate_limit" | "bad_request" | "unavailable" | "protocol";
/** A failure of the provider call. The message never carries provider text: it may echo the prompt. */
export class AiProviderError extends Error {
  constructor(
    public kind: AiProviderErrorKind,
    public status: number | null,
    message: string,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_PRE_TOKEN_RETRIES = 2;
const MAX_RETRY_WINDOW_MS = 10_000;
const MAX_RETRY_AFTER_MS = 5_000;
const BASE_RETRY_MS = 400;
const ANTHROPIC_MAX_TOKENS = 16_000;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;

function parseRetryAfterMs(headers: Headers | Record<string, string | null | undefined> | undefined): number | undefined {
  if (!headers) return undefined;
  const raw = headers instanceof Headers ? headers.get("retry-after") : headers["retry-after"];
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - Date.now()));
  return undefined;
}

function classifyStatus(status: number, retryAfterMs?: number): AiProviderError {
  const kind: AiProviderErrorKind =
    status === 401 || status === 403
      ? "auth"
      : status === 429
        ? "rate_limit"
        : status >= 500 || status === 408
          ? "unavailable"
          : "bad_request";
  return new AiProviderError(kind, status, `The AI provider answered with HTTP ${status}`, retryAfterMs);
}

function classifySdkError(error: unknown, signal: AbortSignal): AiProviderError {
  if (error instanceof AiProviderError) return error;
  if (signal.aborted) throw signal.reason ?? error;
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : null;
  if (status !== null) {
    const headers = (error as { headers?: Headers | Record<string, string | null | undefined> }).headers;
    return classifyStatus(status, parseRetryAfterMs(headers));
  }
  const raw = error as {
    type?: unknown;
    code?: unknown;
    headers?: Headers | Record<string, string | null | undefined>;
    error?: { type?: unknown; code?: unknown; error?: { type?: unknown; code?: unknown } };
  };
  const nestedType = typeof raw?.error?.error?.type === "string" ? raw.error.error.type : undefined;
  const topType = typeof raw?.type === "string" && raw.type !== "error" ? raw.type : undefined;
  const innerType = typeof raw?.error?.type === "string" && raw.error.type !== "error" ? raw.error.type : undefined;
  const errCode =
    typeof raw?.error?.error?.code === "string"
      ? raw.error.error.code
      : typeof raw?.error?.code === "string"
        ? raw.error.code
        : undefined;
  const candidates = [nestedType, topType, innerType, errCode].filter((v): v is string => Boolean(v));
  if (candidates.length) {
    let kind: AiProviderErrorKind = "unavailable";
    for (const token of candidates) {
      if (token === "rate_limit_error" || token === "rate_limit_exceeded" || token === "too_many_requests") {
        kind = "rate_limit";
        break;
      }
      if (token === "authentication_error" || token === "permission_error" || token === "invalid_api_key") {
        kind = "auth";
        break;
      }
      if (
        token === "invalid_request_error" ||
        token === "not_found_error" ||
        token === "request_too_large" ||
        token === "context_length_exceeded"
      ) {
        kind = "bad_request";
        break;
      }
    }
    return new AiProviderError(
      kind,
      null,
      "The AI provider reported an error",
      kind === "rate_limit" ? parseRetryAfterMs(raw.headers) : undefined,
    );
  }
  return new AiProviderError("unavailable", null, "The AI provider could not be reached");
}

function isRetryable(error: AiProviderError): boolean {
  if (error.kind === "rate_limit") return true;
  if (error.kind !== "unavailable") return false;
  return error.status === null || error.status === 408 || error.status === 500 || error.status === 502 || error.status === 503 || error.status === 529;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function guardedFetch(fetchImpl: FetchLike): FetchLike {
  return (input, init) => fetchImpl(input, { ...init, redirect: "error" });
}

/** Retries transient failures ONLY before any text delta has been emitted. */
async function* withPreTokenRetry(
  attempt: () => AsyncGenerator<AiStreamEvent>,
  signal: AbortSignal,
): AsyncGenerator<AiStreamEvent> {
  const started = Date.now();
  let retries = 0;
  while (true) {
    let emittedText = false;
    try {
      for await (const event of attempt()) {
        if (event.type === "text") {
          emittedText = true;
          yield event;
        } else {
          yield retries > 0 ? { ...event, retries } : event;
        }
      }
      return;
    } catch (error) {
      if (signal.aborted) throw error;
      const mapped = classifySdkError(error, signal);
      const elapsed = Date.now() - started;
      if (emittedText || !isRetryable(mapped) || retries >= MAX_PRE_TOKEN_RETRIES || elapsed >= MAX_RETRY_WINDOW_MS) {
        throw mapped;
      }
      const backoff = Math.min(MAX_RETRY_AFTER_MS, BASE_RETRY_MS * 3 ** retries + Math.floor(Math.random() * 120));
      const delay = Math.min(MAX_RETRY_WINDOW_MS - elapsed, mapped.retryAfterMs ?? backoff);
      retries++;
      await sleepAbortable(delay, signal);
    }
  }
}

/** Server-sent events helper retained for unit tests and utilities. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let trailingCR = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      let chunk = decoder.decode(value, { stream: !done });
      if (trailingCR) {
        if (chunk.startsWith("\n")) chunk = chunk.slice(1);
        trailingCR = false;
      }
      if (!done && chunk.endsWith("\r")) {
        trailingCR = true;
        chunk = chunk.slice(0, -1) + "\n";
      }
      buffer += chunk.replace(/\r\n?/g, "\n");
      if (buffer.length > MAX_EVENT_BYTES) {
        throw new AiProviderError("protocol", null, "The AI provider sent an oversized event");
      }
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
      let event: string | undefined;
      const data: string[] = [];
      for (const line of buffer.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const text = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = text;
        else if (field === "data") data.push(text);
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/* ---------------------------------- Anthropic Messages API ---------------------------------- */

type AnthropicBlock = Record<string, unknown> & { type: string };

let fallbackToolCallSeq = 0;
function nextFallbackCallId(): string {
  return `call_${++fallbackToolCallSeq}_${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Only enable SDK browser bypass when running inside a server runtime (Bun/Node) whose
 * globals have been polluted by a DOM test shim (happy-dom/jsdom). Never sets the option
 * in normal production server runtimes, so `anthropic-dangerous-direct-browser-access`
 * is never sent in production.
 */
function allowBrowserShimInServerTest(): boolean {
  const isServerRuntime =
    typeof process !== "undefined" && Boolean(process.versions?.bun || process.versions?.node);
  if (!isServerRuntime) return false;
  return typeof window !== "undefined" || typeof document !== "undefined";
}

class AnthropicProvider implements AiProvider {
  readonly kind = "anthropic" as const;
  private client: Anthropic;
  constructor(private config: AiConfig, fetchImpl: FetchLike) {
    const customGateway = config.baseUrl !== AI_DEFAULT_ANTHROPIC_BASE_URL;
    const browserShim = allowBrowserShimInServerTest();
    const defaultHeaders: Record<string, string | null> = {
      // Never send the browser-access header from server runtimes, even when a DOM test shim is present.
      ...(browserShim ? { "anthropic-dangerous-direct-browser-access": null } : {}),
      // @anthropic-ai/sdk v1+ authenticates via `Authorization: Bearer <key>` on api.anthropic.com.
      // For custom Anthropic-compatible gateways, also send `x-api-key` for v2023-06-01 compatibility.
      ...(customGateway && config.apiKey ? { "x-api-key": config.apiKey } : {}),
    };
    this.client = new Anthropic({
      apiKey: config.apiKey ?? "",
      baseURL: config.baseUrl,
      maxRetries: 0,
      ...(browserShim ? { dangerouslyAllowBrowser: true } : {}),
      ...(Object.keys(defaultHeaders).length ? { defaultHeaders } : {}),
      fetch: guardedFetch(fetchImpl) as unknown as typeof fetch,
    });
  }
  get model() {
    return this.config.model;
  }

  private buildMessages(messages: AiMessage[]): Anthropic.MessageParam[] {
    const out: Anthropic.MessageParam[] = messages.map((message) => {
      if (message.role === "user") {
        return { role: "user", content: [{ type: "text", text: message.text }] };
      }
      if (message.role === "tool") {
        return {
          role: "user",
          content: message.results.map((r) => ({
            type: "tool_result" as const,
            tool_use_id: r.id,
            content: r.text,
            ...(r.isError ? { is_error: true } : {}),
          })),
        };
      }
      if (Array.isArray(message.raw)) {
        return { role: "assistant", content: message.raw as Anthropic.ContentBlockParam[] };
      }
      return {
        role: "assistant",
        content: [
          ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
          ...message.toolCalls.map((c) => ({
            type: "tool_use" as const,
            id: c.id,
            name: c.name,
            input: (c.input ?? {}) as Record<string, unknown>,
          })),
        ],
      };
    });

    // Sliding prompt-cache breakpoint #3: mark the last block of the trailing user/tool turn.
    for (let i = out.length - 1; i >= 0; i--) {
      const msg = out[i]!;
      if (msg.role === "user" && Array.isArray(msg.content) && msg.content.length > 0) {
        const last = msg.content[msg.content.length - 1] as unknown as Record<string, unknown>;
        msg.content[msg.content.length - 1] = { ...last, cache_control: { type: "ephemeral" } } as any;
        break;
      }
    }
    return out;
  }

  private buildTools(tools: AiToolSpec[]): Anthropic.Tool[] {
    const eager = this.config.baseUrl === AI_DEFAULT_ANTHROPIC_BASE_URL;
    return tools.map((t, index) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      ...(eager ? { eager_input_streaming: true } : {}),
      // Prompt-cache breakpoint #2: last tool definition caches the full curated tool catalog.
      ...(index === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
    }));
  }

  private async *streamOnce({ system, messages, tools, toolChoice, signal }: AiRequest): AsyncGenerator<AiStreamEvent> {
    const anthropicTools = tools.length ? this.buildTools(tools) : undefined;
    const params: Anthropic.MessageCreateParamsStreaming = {
      model: this.config.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      stream: true,
      // Prompt-cache breakpoint #1: byte-stable cross-site system prompt.
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: this.buildMessages(messages),
      ...(anthropicTools ? { tools: anthropicTools } : {}),
      ...(anthropicTools && toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
    };

    const stream = await this.client.messages.create(params, { signal });
    const blocks: AnthropicBlock[] = [];
    const partial = new Map<number, string>();
    const hasPartial = new Set<number>();
    let stop: string | null = null;
    let finished = false;
    let text = "";
    const usage: AiUsage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

    for await (const rawEvent of stream) {
      const event = rawEvent as Record<string, any>;
      if (event.type === "error") {
        throw classifySdkError({ error: event.error }, signal);
      }
      if (event.type === "message_start") {
        const u = event.message?.usage;
        if (u) {
          usage.promptTokens += Number(u.input_tokens ?? 0);
          usage.cacheReadTokens += Number(u.cache_read_input_tokens ?? 0);
          usage.cacheWriteTokens += Number(u.cache_creation_input_tokens ?? 0);
          usage.completionTokens += Number(u.output_tokens ?? 0);
        }
      } else if (event.type === "content_block_start") {
        blocks[event.index] = { ...event.content_block };
        if (event.content_block?.type === "tool_use") partial.set(event.index, "");
      } else if (event.type === "content_block_delta") {
        const block = blocks[event.index];
        const delta = event.delta;
        if (!block || !delta) continue;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          block.text = String(block.text ?? "") + delta.text;
          text += delta.text;
          yield { type: "text", delta: delta.text };
        } else if (delta.type === "input_json_delta") {
          const piece = typeof delta.partial_json === "string" ? delta.partial_json : "";
          if (piece.length > 0) {
            hasPartial.add(event.index);
            partial.set(event.index, (partial.get(event.index) ?? "") + piece);
          }
        } else if (delta.type === "thinking_delta") {
          block.thinking = String(block.thinking ?? "") + String(delta.thinking ?? "");
        } else if (delta.type === "signature_delta") {
          block.signature = String(block.signature ?? "") + String(delta.signature ?? "");
        }
      } else if (event.type === "message_delta") {
        if (event.delta?.stop_reason) stop = String(event.delta.stop_reason);
        if (event.usage?.output_tokens !== undefined) {
          usage.completionTokens = Number(event.usage.output_tokens);
        }
      } else if (event.type === "message_stop") {
        finished = true;
      }
    }

    if (signal.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (!finished) {
      throw new AiProviderError("protocol", null, "The AI provider ended the answer early");
    }

    const toolCalls: AiToolCall[] = [];
    blocks.forEach((block, index) => {
      if (!block || block.type !== "tool_use") return;
      const callId = typeof block.id === "string" && block.id ? block.id : nextFallbackCallId();
      block.id = callId;
      // Preserve pre-populated non-empty input from gateways that omit input_json_delta chunks.
      const prePopulated =
        !hasPartial.has(index) &&
        block.input &&
        typeof block.input === "object" &&
        !Array.isArray(block.input) &&
        Object.keys(block.input as Record<string, unknown>).length > 0;
      if (prePopulated) {
        toolCalls.push({ id: callId, name: String(block.name), input: block.input });
        return;
      }
      const parsed = repairToolCallArgs(partial.get(index) ?? "");
      block.input = parsed.input;
      toolCalls.push({
        id: callId,
        name: String(block.name),
        input: parsed.input,
        ...(parsed.invalid ? { invalid: parsed.invalid } : {}),
        ...(parsed.repaired ? { repaired: true } : {}),
      });
    });

    const mappedStop: AiStop =
      stop === "refusal"
        ? "refusal"
        : stop === "max_tokens" || stop === "model_context_window_exceeded"
          ? "length"
          : toolCalls.length && stop === "tool_use"
            ? "tool_use"
            : "end";

    yield {
      type: "done",
      text,
      toolCalls,
      usage,
      raw: blocks.filter(Boolean),
      stop: mappedStop,
    };
  }

  stream(request: AiRequest): AsyncGenerator<AiStreamEvent> {
    return withPreTokenRetry(() => this.streamOnce(request), request.signal);
  }
}

/* ------------------------------ OpenAI-compatible chat completions ------------------------------ */

class OpenAiCompatibleProvider implements AiProvider {
  readonly kind = "openai-compatible" as const;
  private client: OpenAI;
  private supportsStreamOptions = true;
  private supportsToolChoiceNone = true;

  constructor(private config: AiConfig, fetchImpl: FetchLike) {
    this.client = new OpenAI({
      apiKey: config.apiKey ?? "none",
      baseURL: config.baseUrl,
      maxRetries: 0,
      ...(allowBrowserShimInServerTest() ? { dangerouslyAllowBrowser: true } : {}),
      fetch: guardedFetch(fetchImpl) as unknown as typeof fetch,
      defaultHeaders: config.apiKey ? undefined : { authorization: null },
    });
  }
  get model() {
    return this.config.model;
  }

  private buildMessages(system: string, messages: AiMessage[]): OpenAI.ChatCompletionMessageParam[] {
    const out: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: system }];
    for (const message of messages) {
      if (message.role === "user") {
        out.push({ role: "user", content: message.text });
      } else if (message.role === "tool") {
        for (const r of message.results) {
          out.push({ role: "tool", tool_call_id: r.id, content: r.text });
        }
      } else {
        const assistant: Record<string, unknown> = {
          role: "assistant",
          content: message.text || null,
          ...(message.toolCalls.length
            ? {
                tool_calls: message.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
                })),
              }
            : {}),
        };
        if (message.raw && typeof message.raw === "object" && typeof (message.raw as { reasoning_content?: unknown }).reasoning_content === "string") {
          assistant.reasoning_content = (message.raw as { reasoning_content: string }).reasoning_content;
        }
        out.push(assistant as unknown as OpenAI.ChatCompletionMessageParam);
      }
    }
    return out;
  }

  private async createStream(request: AiRequest) {
    const baseMessages = this.buildMessages(request.system, request.messages);
    const hasTools = request.tools.length > 0;
    const mappedTools: OpenAI.ChatCompletionTool[] | undefined = hasTools
      ? request.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        }))
      : undefined;

    const buildBody = (
      useStreamOptions: boolean,
      useToolChoiceNone: boolean,
    ): OpenAI.ChatCompletionCreateParamsStreaming => {
      const omitTools = !mappedTools || (request.toolChoice === "none" && !useToolChoiceNone);
      return {
        model: this.config.model,
        stream: true,
        messages: baseMessages,
        ...(!omitTools ? { tools: mappedTools } : {}),
        ...(!omitTools && request.toolChoice === "none" ? { tool_choice: "none" as const } : {}),
        ...(useStreamOptions ? { stream_options: { include_usage: true } } : {}),
      };
    };

    const statusOf = (err: unknown) =>
      typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;

    const tryStreamOptions = this.supportsStreamOptions;
    const tryToolChoiceNone = this.supportsToolChoiceNone;
    const hasToolChoiceNone = Boolean(mappedTools && request.toolChoice === "none");

    try {
      return await this.client.chat.completions.create(buildBody(tryStreamOptions, tryToolChoiceNone), {
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal.aborted || statusOf(error) !== 400) throw error;

      // Probe optional-field support using local per-request flags; only persist a capability
      // downgrade after the downgraded retry succeeds so unrelated 400s never poison the singleton.
      if (tryStreamOptions) {
        try {
          const stream = await this.client.chat.completions.create(buildBody(false, tryToolChoiceNone), {
            signal: request.signal,
          });
          this.supportsStreamOptions = false;
          return stream;
        } catch (secondError) {
          if (request.signal.aborted) throw secondError;
          if (statusOf(secondError) === 400 && hasToolChoiceNone && tryToolChoiceNone) {
            try {
              const stream = await this.client.chat.completions.create(buildBody(true, false), {
                signal: request.signal,
              });
              this.supportsToolChoiceNone = false;
              return stream;
            } catch (thirdError) {
              if (request.signal.aborted) throw thirdError;
              if (statusOf(thirdError) === 400) {
                const stream = await this.client.chat.completions.create(buildBody(false, false), {
                  signal: request.signal,
                });
                this.supportsStreamOptions = false;
                this.supportsToolChoiceNone = false;
                return stream;
              }
              throw thirdError;
            }
          }
          throw secondError;
        }
      }

      if (hasToolChoiceNone && tryToolChoiceNone) {
        const stream = await this.client.chat.completions.create(buildBody(false, false), {
          signal: request.signal,
        });
        this.supportsToolChoiceNone = false;
        return stream;
      }

      throw error;
    }
  }

  private async *streamOnce(request: AiRequest): AsyncGenerator<AiStreamEvent> {
    const stream = await this.createStream(request);
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const idToIndex = new Map<string, number>();
    let lastCallIndex = -1;
    let text = "";
    let reasoningContent = "";
    let refusalText = "";
    let finish: string | null = null;
    let sawChunk = false;
    let usage: AiUsage | undefined;

    for await (const chunk of stream) {
      sawChunk = true;
      const rawChunk = chunk as unknown as Record<string, any>;
      if (rawChunk.error) {
        throw classifySdkError({ error: rawChunk.error }, request.signal);
      }
      if (chunk.usage) {
        usage = {
          promptTokens: Number(chunk.usage.prompt_tokens ?? 0),
          completionTokens: Number(chunk.usage.completion_tokens ?? 0),
          cacheReadTokens: Number((chunk.usage as any).prompt_tokens_details?.cached_tokens ?? 0),
          cacheWriteTokens: 0,
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = (choice.delta ?? {}) as Record<string, any>;
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        yield { type: "text", delta: delta.content };
      }
      if (typeof delta.refusal === "string" && delta.refusal) {
        refusalText += delta.refusal;
      }
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        reasoningContent += delta.reasoning_content;
      }
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const rawId = typeof call.id === "string" && call.id ? call.id : "";
        const repeatedId = Boolean(rawId && idToIndex.has(rawId));
        let index: number;
        if (Number.isInteger(call.index)) {
          index = call.index as number;
        } else if (repeatedId) {
          index = idToIndex.get(rawId)!;
        } else if (rawId || lastCallIndex < 0) {
          index = calls.size;
        } else {
          index = lastCallIndex;
        }
        lastCallIndex = index;
        if (rawId && !idToIndex.has(rawId)) idToIndex.set(rawId, index);
        const entry = calls.get(index) ?? { id: "", name: "", args: "" };
        if (rawId) entry.id = rawId;
        if (call.function?.name) {
          const nameChunk = String(call.function.name);
          if (!entry.name) entry.name = nameChunk;
          else if (!(repeatedId && entry.name === nameChunk)) entry.name += nameChunk;
        }
        if (typeof call.function?.arguments === "string") entry.args += call.function.arguments;
        calls.set(index, entry);
      }
      if (choice.finish_reason) finish = String(choice.finish_reason);
    }

    if (request.signal.aborted) {
      throw request.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (!sawChunk || !finish) {
      throw new AiProviderError("protocol", null, "The AI provider ended the answer early");
    }

    const toolCalls: AiToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([_index, c]) => {
        const parsed = repairToolCallArgs(c.args);
        return {
          id: c.id || nextFallbackCallId(),
          name: c.name,
          input: parsed.input,
          ...(parsed.invalid ? { invalid: parsed.invalid } : {}),
          ...(parsed.repaired ? { repaired: true } : {}),
        };
      });

    const mappedStop: AiStop =
      refusalText.length > 0 || finish === "content_filter"
        ? "refusal"
        : finish === "length"
          ? "length"
          : toolCalls.length
            ? "tool_use"
            : "end";

    yield {
      type: "done",
      text,
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(reasoningContent ? { raw: { reasoning_content: reasoningContent } } : {}),
      stop: mappedStop,
    };
  }

  stream(request: AiRequest): AsyncGenerator<AiStreamEvent> {
    return withPreTokenRetry(() => this.streamOnce(request), request.signal);
  }
}

export function createAiProvider(config: AiConfig, fetchImpl: FetchLike = fetch): AiProvider {
  return config.provider === "anthropic"
    ? new AnthropicProvider(config, fetchImpl)
    : new OpenAiCompatibleProvider(config, fetchImpl);
}
