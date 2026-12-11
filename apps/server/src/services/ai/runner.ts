import {
  AiProviderError,
  type AiMessage,
  type AiProvider,
  type AiStreamEvent,
  type AiToolCall,
  type AiToolResult,
  type AiUsage,
} from "./provider";
import { createToolXmlScrubber } from "./repair";
import type { AskToolOutcome, AskTools, AskView } from "./tools";

export type AskEvent =
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; ms: number; view?: AskView }
  | { type: "step_boundary" }
  | { type: "text"; delta: string }
  | { type: "done"; toolCalls: number; budgetReached?: boolean }
  | { type: "error"; code: string; message: string };

export type AskRunStats = {
  iterations: number;
  toolCalls: number;
  toolErrors: number;
  repairedArgs: number;
  retries: number;
  usage: AiUsage;
  firstTokenMs: number | null;
  budgetReached: boolean;
  emittedText: boolean;
};

export type AskLoop = {
  provider: AiProvider;
  tools: Pick<AskTools, "specs" | "run"> & { usesDuckDb?: (name: string, input?: unknown) => boolean };
  system: string;
  messages: AiMessage[];
  maxToolCalls: number;
  signal: AbortSignal;
  onStats?: (stats: AskRunStats) => void;
};

const TOOL_CONCURRENCY = 2;
const MAX_CONSECUTIVE_INVALID_ROUNDS = 2;

const errorEvent = (code: string, message: string): AskEvent => ({ type: "error", code, message });
const BUDGET_SKIP_MESSAGE = (max: number) =>
  `Skipped: query budget reached (${max}/${max}). Synthesize the answer from the results already gathered and note anything you could not check.`;

function createSemaphore(limit: number) {
  let active = 0;
  const waiters: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

/**
 * Bounded agentic tool loop with:
 * - Hard iteration limit + consecutive invalid-argument circuit breaker (prevents infinite loops)
 * - Refusal & max_tokens checked BEFORE tool dispatch (never runs truncated calls)
 * - Parallel read-only tool execution bounded to DuckDB per-site concurrency (2)
 * - Zero-waste single synthesis round (`toolChoice: "none"`) once budget is exhausted
 * - Clean `step_boundary` separation between pre-tool prose and post-tool answer
 */
export async function* runAsk(loop: AskLoop): AsyncGenerator<AskEvent> {
  const { provider, tools, system, maxToolCalls, signal } = loop;
  const maxIterations = maxToolCalls + 4;
  const history: AiMessage[] = [...loop.messages];
  const duckDbGate = createSemaphore(TOOL_CONCURRENCY);
  const startedAt = performance.now();

  const stats: AskRunStats = {
    iterations: 0,
    toolCalls: 0,
    toolErrors: 0,
    repairedArgs: 0,
    retries: 0,
    usage: { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    firstTokenMs: null,
    budgetReached: false,
    emittedText: false,
  };

  let consecutiveInvalidRounds = 0;
  let needsStepBoundary = false;

  try {
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      signal.throwIfAborted();
      stats.iterations++;

      const forceSynthesize =
        stats.toolCalls >= maxToolCalls ||
        consecutiveInvalidRounds >= MAX_CONSECUTIVE_INVALID_ROUNDS ||
        iteration === maxIterations - 1;

      if (forceSynthesize && stats.toolCalls >= maxToolCalls) {
        stats.budgetReached = true;
      }

      if (needsStepBoundary) {
        yield { type: "step_boundary" };
        needsStepBoundary = false;
      }

      const scrubber = createToolXmlScrubber();
      let finished: Extract<AiStreamEvent, { type: "done" }> | undefined;
      let turnEmittedText = false;

      for await (const event of provider.stream({
        system,
        messages: history,
        tools: tools.specs,
        toolChoice: forceSynthesize ? "none" : "auto",
        signal,
      })) {
        if (event.type === "text") {
          const clean = scrubber.push(event.delta);
          if (clean) {
            if (stats.firstTokenMs === null) stats.firstTokenMs = Math.round(performance.now() - startedAt);
            stats.emittedText = true;
            turnEmittedText = true;
            yield { type: "text", delta: clean };
          }
        } else {
          const tail = scrubber.flush();
          if (tail) {
            if (stats.firstTokenMs === null) stats.firstTokenMs = Math.round(performance.now() - startedAt);
            stats.emittedText = true;
            turnEmittedText = true;
            yield { type: "text", delta: tail };
          }
          finished = event;
        }
      }

      signal.throwIfAborted();
      if (!finished) {
        yield errorEvent("ai_provider_error", "The AI provider ended the answer early.");
        return;
      }

      if (finished.retries) stats.retries += finished.retries;
      if (finished.usage) {
        stats.usage.promptTokens += finished.usage.promptTokens;
        stats.usage.completionTokens += finished.usage.completionTokens;
        stats.usage.cacheReadTokens += finished.usage.cacheReadTokens;
        stats.usage.cacheWriteTokens += finished.usage.cacheWriteTokens;
      }

      // Check refusal & output truncation BEFORE dispatching any tool calls.
      if (finished.stop === "refusal") {
        yield errorEvent("ai_refused", "The AI provider declined to answer this question.");
        return;
      }
      if (finished.stop === "length") {
        yield errorEvent("ai_truncated", "The answer was cut off by the provider's output limit.");
        return;
      }

      if (!finished.toolCalls.length) {
        yield {
          type: "done",
          toolCalls: stats.toolCalls,
          ...(stats.budgetReached ? { budgetReached: true } : {}),
        };
        return;
      }

      // If the provider ignored toolChoice: "none" on the final convergence round, terminate cleanly.
      if (forceSynthesize) {
        yield errorEvent("ai_tool_limit", "The assistant used its tool-call limit without answering.");
        return;
      }

      history.push({
        role: "assistant",
        text: finished.text,
        toolCalls: finished.toolCalls,
        raw: finished.raw,
      });

      const calls = finished.toolCalls as AiToolCall[];
      for (const call of calls) {
        if (call.repaired) stats.repairedArgs++;
      }

      const results: AiToolResult[] = new Array(calls.length);
      type Scheduled = { index: number; call: AiToolCall; usesDuckDb: boolean };
      const toRun: Scheduled[] = [];
      let validCount = 0;
      let invalidCount = 0;

      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        if (call.invalid) {
          invalidCount++;
          results[i] = { id: call.id, name: call.name, text: call.invalid, isError: true };
          continue;
        }
        if (stats.toolCalls >= maxToolCalls) {
          stats.budgetReached = true;
          results[i] = {
            id: call.id,
            name: call.name,
            text: BUDGET_SKIP_MESSAGE(maxToolCalls),
            isError: true,
          };
          continue;
        }
        validCount++;
        stats.toolCalls++;
        yield { type: "tool_call", id: call.id, name: call.name, input: call.input };
        toRun.push({ index: i, call, usesDuckDb: tools.usesDuckDb ? tools.usesDuckDb(call.name, call.input) : true });
      }

      if (validCount === 0 && invalidCount > 0) {
        consecutiveInvalidRounds++;
      } else {
        consecutiveInvalidRounds = 0;
      }

      // Execute accepted read-only calls concurrently, streaming tool_result as each settles,
      // while writing results[] in exact original call order.
      if (toRun.length > 0) {
        const completedQueue: AskEvent[] = [];
        let notify: (() => void) | null = null;
        let remaining = toRun.length;
        let fatalError: unknown = null;

        const runOne = async ({ index, call, usesDuckDb }: Scheduled) => {
          const runWork = async (): Promise<AskToolOutcome> => {
            signal.throwIfAborted();
            return tools.run(call.name, call.input);
          };
          const started = performance.now();
          const outcome = usesDuckDb ? await duckDbGate(runWork) : await runWork();
          signal.throwIfAborted();
          const ms = Math.round(performance.now() - started);
          if (outcome.isError) stats.toolErrors++;
          const budgetFooter = `\n[budget: ${stats.toolCalls}/${maxToolCalls} tool calls used${stats.toolCalls >= maxToolCalls ? " — answer now with the data gathered" : ""}]`;
          results[index] = {
            id: call.id,
            name: call.name,
            text: outcome.text + budgetFooter,
            isError: outcome.isError,
          };
          completedQueue.push({
            type: "tool_result",
            id: call.id,
            name: call.name,
            ok: !outcome.isError,
            ms,
            ...(outcome.view ? { view: outcome.view } : {}),
          });
        };

        for (const item of toRun) {
          runOne(item)
            .catch((err) => {
              if (!fatalError) fatalError = err;
            })
            .finally(() => {
              remaining--;
              notify?.();
              notify = null;
            });
        }

        const onAbort = () => {
          notify?.();
          notify = null;
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          while (remaining > 0 || completedQueue.length > 0) {
            if (signal.aborted) break;
            if (completedQueue.length === 0 && remaining > 0) {
              await new Promise<void>((resolve) => {
                if (signal.aborted) {
                  resolve();
                  return;
                }
                notify = resolve;
              });
            }
            if (signal.aborted) break;
            while (completedQueue.length > 0) {
              const event = completedQueue.shift()!;
              if (!signal.aborted) yield event;
            }
            if (fatalError) throw fatalError;
          }
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }

      signal.throwIfAborted();
      history.push({ role: "tool", results });

      if (turnEmittedText) {
        needsStepBoundary = true;
      }
    }

    yield errorEvent("ai_tool_limit", "The assistant used its tool-call limit without answering.");
  } catch (error) {
    if (signal.aborted) {
      const timeout = (signal.reason as { name?: string } | undefined)?.name === "TimeoutError";
      yield errorEvent(
        timeout ? "ai_timeout" : "ai_aborted",
        timeout ? "The answer took too long and was stopped." : "Cancelled.",
      );
    } else if (error instanceof AiProviderError) {
      yield errorEvent(
        error.kind === "rate_limit"
          ? "ai_provider_rate_limited"
          : error.kind === "auth"
            ? "ai_provider_auth"
            : "ai_provider_error",
        error.message,
      );
    } else {
      yield errorEvent("ai_failed", "The assistant could not complete the answer.");
    }
  } finally {
    loop.onStats?.(stats);
  }
}
