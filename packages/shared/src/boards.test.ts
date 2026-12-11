import { expect, test } from "bun:test";
import { HttpError } from "./index";
import {
  boardLimits, boardWidgetSegments, emptyBoardDefinition, validBoardDefinition, validBoardInput, validBoardRange,
  type BoardDefinition,
} from "./boards";

const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof HttpError ? `${error.status} ${error.message}` : String(error); }
  return "accepted";
};
const widget = (extra: Record<string, unknown> = {}) => ({ id: "w1", kind: "metric", title: "Visitors", w: 3, h: "s", siteId: "site-1", metric: "visitors", ...extra });
const board = (...widgets: unknown[]) => ({ range: { period: "7d" }, widgets });

test("a definition is normalized to the stored contract", () => {
  const definition = validBoardDefinition(board(
    widget({ title: "  Visitors  ", extra: "dropped" }),
    widget({ id: "w2", kind: "timeseries", metrics: ["visitors", "pageviews"], metric: undefined, w: 8, h: "m" }),
    widget({ id: "w3", kind: "breakdown", dimension: "prop:plan", filters: [{ dimension: "segment", operator: "is", values: ["seg-1"] }, { dimension: "country", operator: "is", values: ["CN"] }], w: 4, h: "l" }),
    widget({ id: "w4", kind: "funnel", funnelId: "f-1", w: 12, h: "l" }),
    widget({ id: "w5", kind: "retention", w: 12, h: "l" }),
    widget({ id: "w6", kind: "realtime" }),
    { id: "w7", kind: "note", title: "", w: 6, h: "s", text: "Line one\n\t<b>not markup</b>" },
  ));
  expect(definition.range).toEqual({ period: "7d" });
  expect(definition.widgets[0]).toEqual({ id: "w1", kind: "metric", title: "Visitors", w: 3, h: "s", siteId: "site-1", filters: [], metric: "visitors" });
  expect(definition.widgets[1]).toMatchObject({ kind: "timeseries", metrics: ["visitors", "pageviews"] });
  // A breakdown without a limit gets the dashboard's nine rows.
  expect(definition.widgets[2]).toMatchObject({ kind: "breakdown", dimension: "prop:plan", limit: 9 });
  expect(boardWidgetSegments(definition.widgets[2]!)).toEqual(["seg-1"]);
  expect(definition.widgets[6]).toEqual({ id: "w7", kind: "note", title: "", w: 6, h: "s", text: "Line one\n\t<b>not markup</b>" });
  expect(boardWidgetSegments(definition.widgets[6]!)).toEqual([]);
  expect(validBoardDefinition(definition)).toEqual(definition);
  expect(validBoardDefinition(emptyBoardDefinition())).toEqual({ range: { period: "28d" }, widgets: [] });
});

test("invalid widgets are refused", () => {
  for (const [name, input] of Object.entries({
    kind: widget({ kind: "sql" }),
    size: widget({ w: 5 }),
    height: widget({ h: "xl" }),
    id: widget({ id: "has space" }),
    site: widget({ siteId: undefined }),
    metric: widget({ metric: "revenue" }),
    title: widget({ title: "x".repeat(boardLimits.titleLength + 1) }),
    titleControl: widget({ title: "a\nb" }),
    noMetrics: widget({ kind: "timeseries", metrics: [] }),
    threeMetrics: widget({ kind: "timeseries", metrics: ["visitors", "visits", "pageviews"] }),
    repeatedMetric: widget({ kind: "timeseries", metrics: ["visitors", "visitors"] }),
    goalBreakdown: widget({ kind: "breakdown", dimension: "goal" }),
    unknownDimension: widget({ kind: "breakdown", dimension: "sql" }),
    limit: widget({ kind: "breakdown", dimension: "page", limit: 500 }),
    funnel: widget({ kind: "funnel" }),
    filters: widget({ filters: [{ dimension: "page", operator: "matches", values: ["/"] }] }),
    tooManyFilters: widget({ filters: Array.from({ length: 13 }, () => ({ dimension: "page", operator: "is", values: ["/"] })) }),
    noteText: { id: "n", kind: "note", w: 6, h: "s", text: 7 },
    noteLength: { id: "n", kind: "note", w: 6, h: "s", text: "x".repeat(boardLimits.noteLength + 1) },
    noteControl: { id: "n", kind: "note", w: 6, h: "s", text: "bell\u0007" },
  })) expect([name, refusal(() => validBoardDefinition(board(input))).slice(0, 3)]).toEqual([name, "400"]);
});

test("board-level limits are enforced", () => {
  const many = Array.from({ length: boardLimits.widgets + 1 }, (_, i) => widget({ id: `w${i}` }));
  expect(refusal(() => validBoardDefinition(board(...many)))).toContain("at most 30 widgets");
  expect(validBoardDefinition(board(...many.slice(1))).widgets).toHaveLength(boardLimits.widgets);
  expect(refusal(() => validBoardDefinition(board(widget(), widget())))).toContain("unique");
  expect(refusal(() => validBoardDefinition({ ...board(), sql: "select 1" }))).toContain("Unknown board field");
  // Thirty long notes exceed the stored size even though each one is valid.
  const notes = Array.from({ length: boardLimits.widgets }, (_, i) => ({ id: `n${i}`, kind: "note", w: 12, h: "l", text: "字".repeat(boardLimits.noteLength) }));
  expect(refusal(() => validBoardDefinition(board(...notes)))).toContain("too large");
});

test("the stored range is a preset; comparisons follow the dashboard's rules", () => {
  expect(validBoardRange(undefined)).toEqual({ period: "28d" });
  expect(validBoardRange({ period: "24h", comparison: "previous_period", matchDayOfWeek: true })).toEqual({ period: "24h", comparison: "previous_period", matchDayOfWeek: true });
  expect(validBoardRange({ period: "realtime", comparison: "previous_year" })).toEqual({ period: "realtime" });
  expect(validBoardRange({ period: "7d", matchDayOfWeek: true })).toEqual({ period: "7d" });
  expect(refusal(() => validBoardRange({ period: "custom", from: "2026-01-01", to: "2026-01-02" }))).toContain("400");
  expect(refusal(() => validBoardRange({ period: "7d", comparison: "custom" }))).toContain("400");
});

test("create needs a name; update needs the loaded version", () => {
  expect(validBoardInput({ name: "  Growth  " })).toEqual({ name: "Growth", visibility: "personal", definition: { range: { period: "28d" }, widgets: [] } });
  expect(refusal(() => validBoardInput({}))).toContain("needs a name");
  expect(refusal(() => validBoardInput({ name: "" }))).toContain("400");
  expect(refusal(() => validBoardInput({ name: "x".repeat(boardLimits.nameLength + 1) }))).toContain("400");
  expect(refusal(() => validBoardInput({ name: "A", visibility: "public" }))).toContain("personal or team");
  expect(refusal(() => validBoardInput({ name: "A", teamId: "other" }))).toContain("Unknown board field");
  expect(validBoardInput({ version: 3, visibility: "team" }, true)).toEqual({ visibility: "team", version: 3 });
  expect(refusal(() => validBoardInput({ name: "A" }, true))).toContain("version");
  const definition: BoardDefinition = validBoardInput({ name: "A", definition: board(widget()) }).definition!;
  expect(definition.widgets).toHaveLength(1);
});
