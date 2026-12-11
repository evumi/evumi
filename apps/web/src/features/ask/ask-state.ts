/** Conversation state for the Ask panel. The server keeps nothing: this thread lives in the page. */

export type AskView = {
  table?: { columns: string[]; rows: (string | number | null)[][]; total: number };
  series?: { metric: string; points: { x: string; y: number }[] };
};
export type AskServerEvent =
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; ms: number; view?: AskView }
  | { type: "step_boundary" }
  | { type: "text"; delta: string }
  | { type: "done"; toolCalls: number; budgetReached?: boolean }
  | { type: "error"; code: string; message: string };

export type AskStepStatus = "running" | "ok" | "failed" | "aborted";
export type AskStep = { id: string; name: string; input: unknown; status: AskStepStatus; ms?: number; view?: AskView };
export type AskAssistantTurn = {
  id: string;
  role: "assistant";
  text: string;
  steps: AskStep[];
  status: "streaming" | "done" | "stopped" | "error";
  budgetReached?: boolean;
  needsParagraphBreak?: boolean;
  error?: { code: string; message: string };
};
export type AskTurn =
  | { id: string; role: "user"; text: string }
  | AskAssistantTurn;

/** Max prior Q&A pairs sent with the newest question: 9 pairs (18) + 1 current = 19 <= server maxMessages (20). */
export const ASK_HISTORY_TURNS = 9;
export const ASK_MAX_HISTORY_MESSAGES = ASK_HISTORY_TURNS * 2 + 1;
export const ASK_MAX_ASSISTANT_CHARS = 12_000;
/** Budget for serialized messages JSON, leaving >= 8 KiB headroom under the server's 64 KiB body limit. */
export const ASK_MAX_PAYLOAD_BYTES = 56 * 1024;

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string) => utf8Encoder.encode(text).length;

function truncateAssistantMessage(content: string): string {
  if (content.length <= ASK_MAX_ASSISTANT_CHARS) return content;
  const sliced = content.slice(0, ASK_MAX_ASSISTANT_CHARS - 1).trimEnd();
  if (sliced) return `${sliced}…`;
  return `${content.trim().slice(0, ASK_MAX_ASSISTANT_CHARS - 1)}…`;
}

let fallbackSeq = 0;

/** Safe ID generator that also works on non-HTTPS self-hosted origins where `crypto.randomUUID` is unavailable. */
export function createTurnId(cryptoImpl: Partial<Crypto> | null = globalThis.crypto): string {
  if (typeof cryptoImpl?.randomUUID === "function") {
    return cryptoImpl.randomUUID();
  }
  if (typeof cryptoImpl?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoImpl.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `ask-${Date.now()}-${++fallbackSeq}`;
}

/** Transitions any still-running tool steps to a terminal state when a stream ends, errors, or aborts. */
export function settleRunningSteps(steps: AskStep[], terminal: "failed" | "aborted"): AskStep[] {
  if (!steps.some((step) => step.status === "running")) return steps;
  return steps.map((step) => (step.status === "running" ? { ...step, status: terminal } : step));
}

export function applyAskEvent(turn: AskAssistantTurn, event: AskServerEvent): AskAssistantTurn {
  switch (event.type) {
    case "text": {
      const separator =
        turn.needsParagraphBreak && turn.text && !turn.text.endsWith("\n\n")
          ? turn.text.endsWith("\n")
            ? "\n"
            : "\n\n"
          : "";
      return { ...turn, text: turn.text + separator + event.delta, needsParagraphBreak: false };
    }
    case "step_boundary":
      return turn.text ? { ...turn, needsParagraphBreak: true } : turn;
    case "tool_call":
      return {
        ...turn,
        ...(turn.text ? { needsParagraphBreak: true } : {}),
        steps: [...turn.steps, { id: event.id, name: event.name, input: event.input, status: "running" }],
      };
    case "tool_result": {
      let targetIndex = -1;
      for (let i = turn.steps.length - 1; i >= 0; i--) {
        if (turn.steps[i]!.id === event.id && turn.steps[i]!.status === "running") {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex < 0) {
        for (let i = turn.steps.length - 1; i >= 0; i--) {
          if (turn.steps[i]!.id === event.id) {
            targetIndex = i;
            break;
          }
        }
      }
      if (targetIndex < 0) return turn;
      return {
        ...turn,
        steps: turn.steps.map((step, i) =>
          i === targetIndex
            ? { ...step, status: event.ok ? "ok" : "failed", ms: event.ms, view: event.view }
            : step,
        ),
      };
    }
    case "done":
      return {
        ...turn,
        status: "done",
        steps: settleRunningSteps(turn.steps, "failed"),
        needsParagraphBreak: false,
        ...(event.budgetReached ? { budgetReached: true } : {}),
      };
    case "error":
      return {
        ...turn,
        status: event.code === "ai_aborted" ? "stopped" : "error",
        steps: settleRunningSteps(turn.steps, event.code === "ai_aborted" ? "aborted" : "failed"),
        needsParagraphBreak: false,
        error: { code: event.code, message: event.message },
      };
  }
}

/** Finalizes a streaming turn once the SSE stream closes: without a `done` event, treat partial output as interrupted. */
export function finishAskStream(turn: AskAssistantTurn, receivedDone: boolean): AskAssistantTurn {
  if (turn.status !== "streaming") return turn;
  if (receivedDone) {
    return { ...turn, status: "done", steps: settleRunningSteps(turn.steps, "failed"), needsParagraphBreak: false };
  }
  return {
    ...turn,
    status: "error",
    steps: settleRunningSteps(turn.steps, "failed"),
    needsParagraphBreak: false,
    error: { code: "ai_stream_interrupted", message: "" },
  };
}

/** Marks an in-flight turn as user-stopped so partial output is never injected into subsequent turns. */
export function abortAskTurn(turn: AskAssistantTurn): AskAssistantTurn {
  if (turn.status !== "streaming") return turn;
  return {
    ...turn,
    status: "stopped",
    steps: settleRunningSteps(turn.steps, "aborted"),
    needsParagraphBreak: false,
    error: { code: "ai_aborted", message: "" },
  };
}

/** Resolves the dashboard period label sent in Ask context, matching safeReportRange's "today" default. */
export function askDashboardLabel(period: string | undefined): string | undefined {
  const effective = period || "today";
  return effective === "custom" ? undefined : effective;
}

/** Formats daily dates, Stats v2 hour/minute strings, ISO datetimes, and epoch-ms buckets for sparkline captions. */
export function formatSeriesPointLabel(raw: string, timezone: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const localDateTime = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(trimmed);
  if (localDateTime) return `${localDateTime[1]} ${localDateTime[2]}`;
  let ms: number | null = null;
  if (/^\d{11,15}$/.test(trimmed)) {
    ms = Number(trimmed);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  if (ms !== null && Number.isFinite(ms)) {
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(ms);
    } catch {
      return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
    }
  }
  return trimmed;
}

/** The thread to send: finished question/answer pairs and the newest question, bounded by turn count, char cap and payload bytes. */
export function askRequestMessages(
  turns: AskTurn[],
  maxPayloadBytes = ASK_MAX_PAYLOAD_BYTES,
): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.role === "user") {
      const answer = turns[i + 1];
      const last = i === turns.length - 1;
      if (last || (answer?.role === "assistant" && answer.status === "done" && answer.text.trim())) {
        out.push({ role: "user", content: turn.text });
      } else {
        continue;
      }
    } else if (turn.status === "done" && turn.text.trim() && out.at(-1)?.role === "user") {
      out.push({ role: "assistant", content: truncateAssistantMessage(turn.text) });
    }
  }
  let recent = out.slice(-ASK_MAX_HISTORY_MESSAGES);
  // A thread must open with a question.
  if (recent[0]?.role === "assistant") recent = recent.slice(1);
  // Drop oldest Q&A pairs if serialized UTF-8 payload would risk exceeding the server's 64 KiB body limit.
  while (recent.length > 1 && utf8ByteLength(JSON.stringify(recent)) > maxPayloadBytes) {
    recent = recent.slice(2);
    if (recent[0]?.role === "assistant") recent = recent.slice(1);
  }
  return recent;
}

/** Server error codes the panel explains in its own words. */
export type AskErrorKind =
  | "not_configured"
  | "disabled"
  | "rate_limited"
  | "daily_limit"
  | "provider_auth"
  | "provider_rate_limited"
  | "refused"
  | "truncated"
  | "timeout"
  | "tool_limit"
  | "provider"
  | "generic";

export function askErrorKind(code: string | undefined): AskErrorKind {
  switch (code) {
    case "ai_not_configured": return "not_configured";
    case "ai_disabled": return "disabled";
    case "ai_rate_limited": return "rate_limited";
    case "ai_daily_limit": return "daily_limit";
    case "ai_provider_auth": return "provider_auth";
    case "ai_provider_rate_limited": return "provider_rate_limited";
    case "ai_refused": return "refused";
    case "ai_truncated": return "truncated";
    case "ai_timeout": return "timeout";
    case "ai_tool_limit": return "tool_limit";
    case "ai_provider_error": return "provider";
    default: return "generic";
  }
}
