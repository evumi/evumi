/** Conversation state for the Ask panel. The server keeps nothing: this thread lives in the page. */

export type AskView = {
  table?: { columns: string[]; rows: (string | number | null)[][]; total: number };
  series?: { metric: string; points: { x: string; y: number }[] };
};
export type AskServerEvent =
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; ms: number; view?: AskView }
  | { type: "text"; delta: string }
  | { type: "done"; toolCalls: number }
  | { type: "error"; code: string; message: string };

export type AskStep = { id: string; name: string; input: unknown; status: "running" | "ok" | "failed"; ms?: number; view?: AskView };
export type AskTurn =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "assistant"; text: string; steps: AskStep[]; status: "streaming" | "done" | "error"; error?: { code: string; message: string } };

export const ASK_HISTORY_TURNS = 12;

export function applyAskEvent(turn: Extract<AskTurn, { role: "assistant" }>, event: AskServerEvent): Extract<AskTurn, { role: "assistant" }> {
  switch (event.type) {
    case "text": return { ...turn, text: turn.text + event.delta };
    case "tool_call": return { ...turn, steps: [...turn.steps, { id: event.id, name: event.name, input: event.input, status: "running" }] };
    case "tool_result": return { ...turn, steps: turn.steps.map(step => step.id === event.id ? { ...step, status: event.ok ? "ok" : "failed", ms: event.ms, view: event.view } : step) };
    case "done": return { ...turn, status: "done" };
    case "error": return { ...turn, status: "error", error: { code: event.code, message: event.message } };
  }
}

/** The thread to send: finished question/answer pairs and the newest question, never a failed or partial answer. */
export function askRequestMessages(turns: AskTurn[]): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.role === "user") {
      const answer = turns[i + 1];
      const last = i === turns.length - 1;
      if (last || (answer?.role === "assistant" && answer.status === "done" && answer.text.trim())) out.push({ role: "user", content: turn.text });
      else continue;
    } else if (turn.status === "done" && turn.text.trim() && out.at(-1)?.role === "user") out.push({ role: "assistant", content: turn.text });
  }
  const recent = out.slice(-ASK_HISTORY_TURNS * 2);
  // A thread must open with a question.
  return recent[0]?.role === "assistant" ? recent.slice(1) : recent;
}

/** Server error codes the panel explains in its own words. */
export type AskErrorKind = "not_configured" | "disabled" | "rate_limited" | "daily_limit" | "provider_auth" | "provider_rate_limited" | "refused" | "truncated" | "timeout" | "tool_limit" | "provider" | "generic";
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
