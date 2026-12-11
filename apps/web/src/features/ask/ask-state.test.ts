import { expect, test } from "bun:test";
import { applyAskEvent, askErrorKind, askRequestMessages, type AskTurn } from "./ask-state";
import { readAskEvents } from "./ask-api";
import { parseAskMarkdown } from "./ask-markdown";

const assistant = (over: Partial<Extract<AskTurn, { role: "assistant" }>> = {}): Extract<AskTurn, { role: "assistant" }> => ({ id: "a", role: "assistant", text: "", steps: [], status: "streaming", ...over });

test("events build an assistant turn: steps run, finish with a view, text streams, errors end it", () => {
  let turn = assistant();
  turn = applyAskEvent(turn, { type: "tool_call", id: "t1", name: "query_overview", input: { a: 1 } });
  expect(turn.steps).toEqual([{ id: "t1", name: "query_overview", input: { a: 1 }, status: "running" }]);
  turn = applyAskEvent(turn, { type: "tool_result", id: "t1", name: "query_overview", ok: true, ms: 12, view: { series: { metric: "visitors", points: [] } } });
  expect(turn.steps[0]).toMatchObject({ status: "ok", ms: 12, view: { series: { metric: "visitors" } } });
  turn = applyAskEvent(applyAskEvent(turn, { type: "text", delta: "Vis" }), { type: "text", delta: "itors" });
  expect(turn.text).toBe("Visitors");
  expect(applyAskEvent(turn, { type: "done", toolCalls: 1 }).status).toBe("done");
  expect(applyAskEvent(turn, { type: "error", code: "ai_timeout", message: "x" })).toMatchObject({ status: "error", error: { code: "ai_timeout" }, text: "Visitors" });
  expect(applyAskEvent(turn, { type: "tool_result", id: "t1", name: "q", ok: false, ms: 1 }).steps[0]!.status).toBe("failed");
});

test("the request keeps finished pairs and the new question, and drops failed or partial answers", () => {
  const turns: AskTurn[] = [
    { id: "1", role: "user", text: "q1" }, assistant({ id: "2", text: "a1", status: "done" }),
    { id: "3", role: "user", text: "q2" }, assistant({ id: "4", text: "partial", status: "error" }),
    { id: "5", role: "user", text: "q3" },
  ];
  expect(askRequestMessages(turns)).toEqual([{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q3" }]);
  expect(askRequestMessages([{ id: "1", role: "user", text: "only" }])).toEqual([{ role: "user", content: "only" }]);
});

test("known server codes map to panel messages, others are generic", () => {
  expect(askErrorKind("ai_disabled")).toBe("disabled");
  expect(askErrorKind("ai_daily_limit")).toBe("daily_limit");
  expect(askErrorKind("ai_provider_error")).toBe("provider");
  expect(askErrorKind("two_factor_required")).toBe("generic");
  expect(askErrorKind(undefined)).toBe("generic");
});

test("the event reader reassembles events split across chunks", async () => {
  const text = 'event: text\ndata: {"type":"text","delta":"Hel"}\n\nevent: done\ndata: {"type":"done","toolCalls":0}\n\n';
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 9) c.enqueue(bytes.slice(i, i + 9)); c.close(); } });
  const events = []; for await (const e of readAskEvents(body)) events.push(e);
  expect(events).toEqual([{ type: "text", delta: "Hel" }, { type: "done", toolCalls: 0 }]);
});

test("the markdown subset parses tables, lists, headings and paragraphs", () => {
  const blocks = parseAskMarkdown("## Result\nVisitors **rose**.\nSecond line\n\n| Page | Visitors |\n|---|---:|\n| /a | 3 |\n| /b | 2 |\n\n- one\n- two\n\n1. first\n2. second");
  expect(blocks).toEqual([
    { kind: "heading", text: "Result" },
    { kind: "paragraph", text: "Visitors **rose**.\nSecond line" },
    { kind: "table", header: ["Page", "Visitors"], rows: [["/a", "3"], ["/b", "2"]] },
    { kind: "list", ordered: false, items: ["one", "two"] },
    { kind: "list", ordered: true, items: ["first", "second"] },
  ]);
  expect(parseAskMarkdown("a | b is not a table")).toEqual([{ kind: "paragraph", text: "a | b is not a table" }]);
});
