import { expect, test } from "bun:test";
import {
  ASK_HISTORY_TURNS,
  ASK_MAX_ASSISTANT_CHARS,
  ASK_MAX_HISTORY_MESSAGES,
  ASK_MAX_PAYLOAD_BYTES,
  abortAskTurn,
  applyAskEvent,
  askDashboardLabel,
  askErrorKind,
  askRequestMessages,
  createTurnId,
  finishAskStream,
  formatSeriesPointLabel,
  settleRunningSteps,
  type AskAssistantTurn,
  type AskTurn,
} from "./ask-state";
import { readAskEvents } from "./ask-api";
import { safeAskHref } from "./ask-markdown";

const assistant = (over: Partial<AskAssistantTurn> = {}): AskAssistantTurn => ({
  id: "a",
  role: "assistant",
  text: "",
  steps: [],
  status: "streaming",
  ...over,
});

test("events build an assistant turn, separate step boundaries, settle running steps, and record budgetReached", () => {
  let turn = assistant();
  turn = applyAskEvent(turn, { type: "text", delta: "Checking sources." });
  turn = applyAskEvent(turn, { type: "tool_call", id: "t1", name: "query_analytics", input: { a: 1 } });
  expect(turn.steps).toEqual([{ id: "t1", name: "query_analytics", input: { a: 1 }, status: "running" }]);
  turn = applyAskEvent(turn, { type: "tool_result", id: "t1", name: "query_analytics", ok: true, ms: 12, view: { series: { metric: "visitors", points: [] } } });
  expect(turn.steps[0]).toMatchObject({ status: "ok", ms: 12, view: { series: { metric: "visitors" } } });
  turn = applyAskEvent(turn, { type: "step_boundary" });
  turn = applyAskEvent(turn, { type: "text", delta: "Top source is Google." });
  expect(turn.text).toBe("Checking sources.\n\nTop source is Google.");

  const done = applyAskEvent(turn, { type: "done", toolCalls: 1, budgetReached: true });
  expect(done.status).toBe("done");
  expect(done.budgetReached).toBe(true);

  // Running steps settle cleanly on error or abort.
  const running = applyAskEvent(assistant(), { type: "tool_call", id: "t2", name: "get_site_overview", input: {} });
  expect(applyAskEvent(running, { type: "error", code: "ai_timeout", message: "x" }).steps[0]!.status).toBe("failed");
  expect(applyAskEvent(running, { type: "error", code: "ai_aborted", message: "x" }).steps[0]!.status).toBe("aborted");
  expect(settleRunningSteps(running.steps, "aborted")[0]!.status).toBe("aborted");
});

test("the request keeps finished pairs and the new question, and drops failed or partial answers", () => {
  const turns: AskTurn[] = [
    { id: "1", role: "user", text: "q1" }, assistant({ id: "2", text: "a1", status: "done" }),
    { id: "3", role: "user", text: "q2" }, assistant({ id: "4", text: "partial", status: "error" }),
    { id: "5", role: "user", text: "q3" },
  ];
  expect(askRequestMessages(turns)).toEqual([
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q3" },
  ]);
  expect(askRequestMessages([{ id: "1", role: "user", text: "only" }])).toEqual([{ role: "user", content: "only" }]);
});

test("known server codes map to panel messages, others are generic", () => {
  expect(askErrorKind("ai_disabled")).toBe("disabled");
  expect(askErrorKind("ai_daily_limit")).toBe("daily_limit");
  expect(askErrorKind("ai_provider_error")).toBe("provider");
  expect(askErrorKind("two_factor_required")).toBe("generic");
  expect(askErrorKind(undefined)).toBe("generic");
});

test("readAskEvents reassembles split CRLF across chunks, ignores keepalives, and flushes trailing EOF block", async () => {
  const parts = [
    ": keepalive\r\n\r\nevent: text\r",
    '\ndata: {"type":"text","delta":"Hel"}\r\n\r\n',
    'event: done\ndata: {"type":"done","toolCalls":0}',
  ];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
  const events = [];
  for await (const e of readAskEvents(body)) events.push(e);
  expect(events).toEqual([
    { type: "text", delta: "Hel" },
    { type: "done", toolCalls: 0 },
  ]);
});

test("createTurnId works even when crypto.randomUUID or crypto is unavailable on plain HTTP", () => {
  const fromValues = createTurnId({
    getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
      (arr as unknown as Uint8Array).fill(0xab);
      return arr;
    },
  });
  expect(fromValues).toBe("abababababababababababababababab");
  const fallbackA = createTurnId(null);
  const fallbackB = createTurnId(null);
  expect(fallbackA).toMatch(/^ask-\d+-\d+$/);
  expect(fallbackA).not.toBe(fallbackB);
});

test("safeAskHref allows only http and https links", () => {
  expect(safeAskHref("https://example.com/path")).toBe("https://example.com/path");
  expect(safeAskHref("http://localhost:3000/a")).toBe("http://localhost:3000/a");
  expect(safeAskHref("javascript:alert(1)")).toBe("");
  expect(safeAskHref("data:text/html,<script>alert(1)</script>")).toBe("");
  expect(safeAskHref("/relative")).toBe("");
});

test("askRequestMessages caps turns to 19 messages, truncates long assistant text to 12k chars, and respects 56 KiB UTF-8 payload budget", () => {
  expect(ASK_HISTORY_TURNS).toBe(9);
  expect(ASK_MAX_HISTORY_MESSAGES).toBe(19);

  // 15 completed pairs + 1 current user question => capped at 19 alternating messages starting and ending with user.
  const manyTurns: AskTurn[] = [];
  for (let i = 0; i < 15; i++) {
    manyTurns.push({ id: `u${i}`, role: "user", text: `q${i}` });
    manyTurns.push(assistant({ id: `a${i}`, text: `a${i}`, status: "done" }));
  }
  manyTurns.push({ id: "u15", role: "user", text: "q15" });
  const capped = askRequestMessages(manyTurns);
  expect(capped).toHaveLength(19);
  expect(capped[0]).toEqual({ role: "user", content: "q6" });
  expect(capped.at(-1)).toEqual({ role: "user", content: "q15" });

  // Prior assistant messages > 12,000 chars are truncated cleanly.
  const longAssistant = "A".repeat(15_000);
  const truncated = askRequestMessages([
    { id: "u0", role: "user", text: "q0" },
    assistant({ id: "a0", text: longAssistant, status: "done" }),
    { id: "u1", role: "user", text: "q1" },
  ]);
  expect(truncated[1]!.content.length).toBeLessThanOrEqual(ASK_MAX_ASSISTANT_CHARS);
  expect(truncated[1]!.content.endsWith("…")).toBe(true);

  // Heavy UTF-8 CJK history drops oldest pairs to stay within 56 KiB payload budget.
  const heavyTurns: AskTurn[] = [];
  for (let i = 0; i < 8; i++) {
    heavyTurns.push({ id: `u${i}`, role: "user", text: `问题${i}` });
    heavyTurns.push(assistant({ id: `a${i}`, text: "访".repeat(8_000), status: "done" }));
  }
  heavyTurns.push({ id: "u8", role: "user", text: "最新问题" });
  const budgeted = askRequestMessages(heavyTurns);
  expect(new TextEncoder().encode(JSON.stringify(budgeted)).length).toBeLessThanOrEqual(ASK_MAX_PAYLOAD_BYTES);
  expect(budgeted[0]!.role).toBe("user");
  expect(budgeted.at(-1)).toEqual({ role: "user", content: "最新问题" });
});

test("abrupt SSE close or user Stop after partial text never marks turn done or leaks into history", () => {
  let turn = assistant();
  turn = applyAskEvent(turn, { type: "tool_call", id: "t1", name: "query_analytics", input: {} });
  turn = applyAskEvent(turn, { type: "text", delta: "Partial answer..." });

  // Abrupt EOF without `done` event -> error, NOT done.
  const interrupted = finishAskStream(turn, false);
  expect(interrupted.status).toBe("error");
  expect(interrupted.steps[0]!.status).toBe("failed");

  // User Stop after partial text -> stopped, NOT done.
  const stopped = abortAskTurn(turn);
  expect(stopped.status).toBe("stopped");
  expect(stopped.steps[0]!.status).toBe("aborted");

  // Neither interrupted nor stopped partial turns are sent in subsequent askRequestMessages().
  const next = askRequestMessages([
    { id: "u1", role: "user", text: "first" },
    stopped,
    { id: "u2", role: "user", text: "second" },
    interrupted,
    { id: "u3", role: "user", text: "third" },
  ]);
  expect(next).toEqual([{ role: "user", content: "third" }]);
});

test("duplicate tool_call IDs update only the latest running step on tool_result", () => {
  let turn = assistant();
  turn = applyAskEvent(turn, { type: "tool_call", id: "dup", name: "get_site_overview", input: { round: 1 } });
  turn = applyAskEvent(turn, { type: "tool_result", id: "dup", name: "get_site_overview", ok: true, ms: 10 });
  turn = applyAskEvent(turn, { type: "tool_call", id: "dup", name: "query_analytics", input: { round: 2 } });
  turn = applyAskEvent(turn, { type: "tool_result", id: "dup", name: "query_analytics", ok: false, ms: 25 });
  expect(turn.steps).toHaveLength(2);
  expect(turn.steps[0]).toMatchObject({ name: "get_site_overview", status: "ok", ms: 10 });
  expect(turn.steps[1]).toMatchObject({ name: "query_analytics", status: "failed", ms: 25 });
});

test("askDashboardLabel never emits literal 'undefined' and formatSeriesPointLabel formats hour/minute buckets", () => {
  expect(askDashboardLabel(undefined)).toBe("today");
  expect(askDashboardLabel("custom")).toBeUndefined();
  expect(askDashboardLabel("7d")).toBe("7d");
  expect(askDashboardLabel("all")).toBe("all");

  expect(formatSeriesPointLabel("2026-12-01", "UTC")).toBe("2026-12-01");
  expect(formatSeriesPointLabel("2026-12-10 08:00:00", "UTC")).toBe("2026-12-10 08:00");
  expect(formatSeriesPointLabel("2026-12-10T08:00:00Z", "Asia/Shanghai")).toBe("2026-12-10 16:00");
  expect(formatSeriesPointLabel(String(Date.parse("2026-12-10T08:30:00Z")), "UTC")).toBe("2026-12-10 08:30");
  expect(formatSeriesPointLabel(String(Date.parse("2026-12-10T08:30:00Z")), "Asia/Shanghai")).toBe("2026-12-10 16:30");
});
