import { consumeAiRequest, listSegments, refundAiRequest, siteGoals, sitePreferences, teamAiEnabled } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { aiStatus, type AiConfig } from "@evumi/shared/ai";
import type { ServerServices } from "../index";
import { MemoryAskLimiter, type AskLimiter } from "./limits";
import { askBasePrompt, askContextBlock, type AskContextHints } from "./prompts";
import type { AiMessage, AiProvider } from "./provider";
import { runAsk, type AskEvent, type AskRunStats } from "./runner";
import { createAskTools } from "./tools";
import type { AskContext } from "./tools/dates-filters";

export { askBasePrompt, askContextBlock, type AskContextHints } from "./prompts";
export { runAsk, type AskEvent, type AskLoop, type AskRunStats } from "./runner";
export type { AskContext } from "./tools/dates-filters";

/** Machine-readable reasons the console turns into messages. */
export const ASK_NOT_CONFIGURED = "ai_not_configured";
export const ASK_DISABLED = "ai_disabled";
export const ASK_RATE_LIMITED = "ai_rate_limited";

export const ASK_LIMITS = {
  maxBodyBytes: 64 * 1024,
  maxMessages: 20,
  maxUserChars: 4000,
  maxAssistantChars: 12000,
  maxFilterChars: 3000,
  maxResultChars: 12000,
  perMinute: 10,
  concurrent: 2,
};

export const ASK_HEARTBEAT_MS = 15_000;
/** Safe upper bound for JS Date and 4-digit YYYY-MM-DD formatting across all IANA timezones. */
export const MAX_ASK_TIMESTAMP_MS = Date.UTC(9999, 0, 1);

const REFUNDABLE_OUTCOMES = new Set([
  "ai_provider_auth",
  "ai_provider_error",
  "ai_provider_rate_limited",
  "ai_failed",
]);

export type AskInput = { messages: { role: "user" | "assistant"; content: string }[]; context: AskContext };

/** Validates the body of an ask request. The client keeps the thread; nothing is stored here. */
export function parseAskBody(body: unknown): AskInput {
  const fail = () => new HttpError(400, "Invalid request");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail();
  const { messages, context } = body as { messages?: unknown; context?: unknown };
  if (!Array.isArray(messages) || !messages.length || messages.length > ASK_LIMITS.maxMessages) throw fail();
  const parsed = messages.map((entry): AskInput["messages"][number] => {
    if (!entry || typeof entry !== "object") throw fail();
    const { role, content } = entry as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !content.trim()) throw fail();
    if (content.length > (role === "user" ? ASK_LIMITS.maxUserChars : ASK_LIMITS.maxAssistantChars)) {
      throw new HttpError(413, "Message too long");
    }
    return { role, content };
  });
  if (
    parsed[0]!.role !== "user" ||
    parsed.at(-1)!.role !== "user" ||
    parsed.some((m, i) => i > 0 && m.role === parsed[i - 1]!.role)
  ) {
    throw fail();
  }
  if (!context || typeof context !== "object" || Array.isArray(context)) throw fail();
  const { start, end, label, filters } = context as Record<string, unknown>;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    (start as number) < 0 ||
    (end as number) > MAX_ASK_TIMESTAMP_MS ||
    (end as number) <= (start as number)
  ) {
    throw fail();
  }
  if (label !== undefined && (typeof label !== "string" || label.length > 60)) throw fail();
  if (filters !== undefined && (!Array.isArray(filters) || filters.length > 50 || JSON.stringify(filters).length > ASK_LIMITS.maxFilterChars)) {
    throw fail();
  }
  return {
    messages: parsed,
    context: {
      start: start as number,
      end: end as number,
      ...(label ? { label: label.replace(/[<>\r\n]/g, " ").trim() } : {}),
      ...(filters?.length ? { filters } : {}),
    },
  };
}

export class AskLimitError extends HttpError {
  constructor(code: string, message: string, public retryAfter: number) {
    super(429, message, code);
  }
}

export type AskRuntime = { config: AiConfig; provider: AiProvider; limiter?: AskLimiter };

/** Authorizes an ask request for one site and streams the answer as server-sent events. */
export class AskService {
  private limiter: AskLimiter;
  private heartbeatMs: number;
  constructor(
    private services: ServerServices,
    private runtime: AskRuntime | null,
    private log: (line: Record<string, unknown>) => void = (line) => console.info(JSON.stringify(line)),
    options: { limiter?: AskLimiter; heartbeatMs?: number } = {},
  ) {
    this.limiter = options.limiter ?? runtime?.limiter ?? new MemoryAskLimiter();
    this.heartbeatMs = options.heartbeatMs ?? ASK_HEARTBEAT_MS;
  }

  /** What the console needs to show the button: configuration, the team's choice and whether the viewer may change it. */
  status(userId: string, siteId: string) {
    const { db } = this.services;
    const site = db.site(userId, siteId);
    const role = db.teamRole(userId, site.teamId);
    return {
      ...aiStatus(this.runtime?.config),
      teamEnabled: teamAiEnabled(db, site.teamId),
      teamId: site.teamId,
      canManage: role === "owner" || role === "admin",
    };
  }

  async respond(userId: string, siteId: string, rawBody: unknown, requestSignal: AbortSignal): Promise<Response> {
    const { db } = this.services;
    if (!this.runtime) {
      throw new HttpError(503, "The AI assistant is not configured on this server", ASK_NOT_CONFIGURED);
    }
    // Site access first: refuses non-members, guests without a grant and members locked out by team 2FA.
    const site = db.site(userId, siteId);
    if (!teamAiEnabled(db, site.teamId)) {
      throw new HttpError(403, "The AI assistant is turned off for this team", ASK_DISABLED);
    }
    const input = parseAskBody(rawBody);
    const { config, provider } = this.runtime;
    const now = Date.now();
    const runId = crypto.randomUUID();
    const leaseMs = Math.max(config.timeoutMs + 30_000, 120_000);

    const reservedDay = new Date(now).toISOString().slice(0, 10);
    let dailyReserved = false;
    let limiterAcquired = false;
    try {
      // Check daily quota BEFORE consuming an RPM slot so daily-limit rejections never burn RPM quota.
      if (!consumeAiRequest(db, userId, config.userDailyRequests, now)) {
        const retryAfter = Math.max(1, Math.ceil((Date.parse(reservedDay) + 86_400_000 - now) / 1000));
        throw new AskLimitError("ai_daily_limit", "Daily question limit reached", retryAfter);
      }
      dailyReserved = true;

      const decision = await this.limiter.acquire(
        userId,
        { perMinute: ASK_LIMITS.perMinute, concurrent: ASK_LIMITS.concurrent, leaseMs },
        runId,
        now,
      );
      if (!decision.ok) {
        throw new AskLimitError(decision.code, decision.message, decision.retryAfter);
      }
      limiterAcquired = true;

      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, requestSignal, AbortSignal.timeout(config.timeoutMs)]);
      const tools = createAskTools({
        services: this.services,
        userId,
        site,
        context: input.context,
        signal,
        maxResultChars: ASK_LIMITS.maxResultChars,
        now,
      });

      const prefs = sitePreferences(db, site.id);
      const hints: AskContextHints = {
        goalsCount: siteGoals(db, site.id).length,
        funnelsCount: db.funnels(userId, site.id).length,
        segmentsCount: listSegments(db, userId, site.id).length,
        seoConnected: tools.seoConnected,
        identityMode: prefs.visitorIdentity,
        maxToolCalls: config.maxToolCalls,
      };

      const messages: AiMessage[] = input.messages.map((m, i) =>
        m.role === "assistant"
          ? { role: "assistant", text: m.content, toolCalls: [] }
          : {
              role: "user",
              text:
                i === input.messages.length - 1
                  ? `${askContextBlock(site, input.context, now, hints)}\n\n${m.content}`
                  : m.content,
            },
      );

      let runStats: AskRunStats | undefined;
      const loop = runAsk({
        provider,
        tools,
        system: askBasePrompt(),
        messages,
        maxToolCalls: config.maxToolCalls,
        signal,
        onStats: (stats) => {
          runStats = stats;
        },
      });

      const encoder = new TextEncoder();
      const started = performance.now();
      const limiter = this.limiter;
      const log = this.log;
      const heartbeatMs = this.heartbeatMs;
      let outcome = "ok";
      let released = false;

      const release = async () => {
        if (released) return;
        released = true;
        try {
          await limiter.release(userId, runId);
        } catch {
          // Best-effort limiter release; lease TTL bounds residual slots.
        }
        const isAborted = outcome === "aborted" || outcome === "ai_aborted";
        const shouldRefund =
          config.userDailyRequests > 0 &&
          (REFUNDABLE_OUTCOMES.has(outcome) ||
            (isAborted && (runStats?.toolCalls ?? 0) === 0 && !runStats?.emittedText));
        if (shouldRefund) {
          try {
            refundAiRequest(db, userId, reservedDay);
          } catch {
            // Best-effort refund if DB closed during shutdown.
          }
        }
        // Counts, tokens and latency only: never the question, the answer, tool args or tool results.
        log({
          event: "ask",
          outcome,
          provider: provider.kind,
          model: provider.model,
          iterations: runStats?.iterations ?? 0,
          toolCalls: runStats?.toolCalls ?? 0,
          toolErrors: runStats?.toolErrors ?? 0,
          repairedArgs: runStats?.repairedArgs ?? 0,
          retries: runStats?.retries ?? 0,
          promptTokens: runStats?.usage.promptTokens ?? 0,
          completionTokens: runStats?.usage.completionTokens ?? 0,
          cacheReadTokens: runStats?.usage.cacheReadTokens ?? 0,
          cacheWriteTokens: runStats?.usage.cacheWriteTokens ?? 0,
          firstTokenMs: runStats?.firstTokenMs ?? null,
          ms: Math.round(performance.now() - started),
          quotaRefunded: shouldRefund,
        });
      };

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const sendRaw = (chunk: string) => {
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              // The client is already gone.
            }
          };
          const send = (event: AskEvent) => sendRaw(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          const heartbeat =
            heartbeatMs > 0
              ? setInterval(() => {
                  sendRaw(": keepalive\n\n");
                }, heartbeatMs)
              : undefined;
          try {
            for await (const event of loop) {
              if (event.type === "error") outcome = event.code;
              if (signal.aborted && event.type !== "error") break;
              send(event);
            }
          } finally {
            if (heartbeat) clearInterval(heartbeat);
            if (outcome === "ok" && signal.aborted) {
              const timeout = (signal.reason as { name?: string } | undefined)?.name === "TimeoutError";
              outcome = timeout ? "ai_timeout" : "ai_aborted";
            }
            await release();
            try {
              controller.close();
            } catch {
              // The client is already gone.
            }
          }
        },
        // The client disconnected: cancel the provider call and in-flight report queries.
        cancel() {
          if (outcome === "ok") outcome = "ai_aborted";
          abort.abort();
        },
      });

      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no",
        },
      });
    } catch (error) {
      if (limiterAcquired) {
        await this.limiter.release(userId, runId).catch(() => {});
      }
      if (dailyReserved) {
        try {
          refundAiRequest(db, userId, reservedDay);
        } catch {
          // Best-effort refund.
        }
      }
      throw error;
    }
  }
}
