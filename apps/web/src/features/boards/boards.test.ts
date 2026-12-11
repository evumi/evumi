import { describe, expect, test } from "bun:test";
import { localizeError } from "@evumi/i18n";
import { boardLimits, validBoardDefinition, type BoardWidget } from "@evumi/shared";
import { selfTrackingPath } from "../../lib/self-tracking";
import { boardSearchFor, boardSelection, savableRange, sameRange, validateBoardSearch } from "./board-search";
import { dropWidget, heightClass, moveWidget, newWidget, newWidgetId, sameDefinition, stepHeight, stepWidth, widthClass } from "./layout";
import { createRequestLimiter } from "./request-limit";

const ids = (widgets: readonly { id: string }[]) => widgets.map((widget) => widget.id).join("");
const row = ["a", "b", "c", "d"].map((id) => ({ id }));

describe("board layout", () => {
  test("keyboard moves shift one widget and leave the rest in order", () => {
    expect(ids(moveWidget(row, 0, 1))).toBe("bacd");
    expect(ids(moveWidget(row, 3, 0))).toBe("dabc");
    expect(ids(moveWidget(row, 1, 3))).toBe("acdb");
    // Out of range or no-op moves return the same array, so nothing re-renders or becomes dirty.
    for (const [from, to] of [[0, -1], [3, 4], [2, 2], [9, 0], [0.5, 1]] as const) expect(moveWidget(row, from, to)).toBe(row);
    expect(ids(row)).toBe("abcd");
  });

  test("a drop lands before or after its target", () => {
    expect(ids(dropWidget(row, "a", "c", false))).toBe("bacd");
    expect(ids(dropWidget(row, "a", "c", true))).toBe("bcad");
    expect(ids(dropWidget(row, "d", "a", false))).toBe("dabc");
    expect(ids(dropWidget(row, "d", "a", true))).toBe("adbc");
    expect(ids(dropWidget(row, "b", "d", true))).toBe("acdb");
    // Dropping on itself, or with a widget that is gone, changes nothing.
    expect(dropWidget(row, "b", "b", true)).toBe(row);
    expect(dropWidget(row, "x", "a", true)).toBe(row);
    expect(dropWidget(row, "a", "x", true)).toBe(row);
  });

  test("sizes step through the presets and stop at the ends", () => {
    expect([stepWidth(3, -1), stepWidth(3, 1), stepWidth(8, 1), stepWidth(12, 1)]).toEqual([3, 4, 12, 12]);
    expect([stepHeight("s", -1), stepHeight("s", 1), stepHeight("l", 1)]).toEqual(["s", "m", "l"]);
    // Every preset has grid classes; phones never get a column span.
    for (const w of [3, 4, 6, 8, 12] as const) expect(widthClass(w)).toMatch(/^md:col-span-\d+/);
    for (const h of ["s", "m", "l"] as const) expect(heightClass(h)).toMatch(/^min-h-.+ md:h-/);
  });

  test("new widgets satisfy the stored contract", () => {
    const widgets: BoardWidget[] = [];
    for (const kind of ["metric", "timeseries", "breakdown", "retention", "realtime"] as const)
      widgets.push(newWidget(kind, newWidgetId(widgets), "site-1"));
    widgets.push({ ...newWidget("funnel", newWidgetId(widgets), "site-1"), funnelId: "f1" } as BoardWidget);
    widgets.push({ ...newWidget("note", newWidgetId(widgets), ""), text: "Hello" } as BoardWidget);
    expect(new Set(widgets.map((widget) => widget.id)).size).toBe(widgets.length);
    expect(validBoardDefinition({ range: { period: "28d" }, widgets })).toEqual({ range: { period: "28d" }, widgets });
    // An ID that is taken, or empty after cleaning, is drawn again.
    const draws = ["!!!", widgets[0]!.id, "fresh-id"];
    expect(newWidgetId(widgets, () => draws.shift()!)).toBe("fresh-id");
    expect(sameDefinition({ widgets }, { widgets: [...widgets] })).toBe(true);
    expect(sameDefinition({ widgets }, { widgets: moveWidget(widgets, 0, 1) })).toBe(false);
  });

  test("newWidgetId falls back cleanly when crypto.randomUUID is unavailable on plain HTTP", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const fakeCrypto = { getRandomValues: (buf: Uint8Array) => buf.fill(0xab) };
    Object.defineProperty(globalThis, "crypto", { value: fakeCrypto, configurable: true, writable: true });
    try {
      const id = newWidgetId([]);
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,12}$/);
    } finally {
      if (desc) Object.defineProperty(globalThis, "crypto", desc);
    }
  });
});

describe("board dates", () => {
  const saved = { period: "7d", comparison: "previous_period" } as const;

  test("the address overrides the saved range only when it names a period", () => {
    expect(boardSelection(validateBoardSearch({}), saved)).toEqual(saved);
    expect(boardSelection(validateBoardSearch({ comparison: "previous_year" }), saved)).toEqual(saved);
    expect(boardSelection(validateBoardSearch({ period: "24h" }), saved)).toEqual({ period: "24h" });
    expect(validateBoardSearch({ period: "custom", from: "2026-01-01", to: "2026-01-31", comparison: "custom", compareFrom: "2025-12-01", compareTo: "2025-12-31" }))
      .toEqual({ period: "custom", from: "2026-01-01", to: "2026-01-31", comparison: "custom", compareFrom: "2025-12-01", compareTo: "2025-12-31" });
    // Broken input falls back to the board's own range instead of an error page.
    expect(validateBoardSearch({ period: "custom", from: "2026-02-01", to: "2026-01-01" })).toEqual({});
    expect(validateBoardSearch({ period: "nope", from: "2026-01-01" })).toEqual({});
    expect(validateBoardSearch({ period: "realtime", comparison: "previous_period" })).toEqual({ period: "realtime" });
    expect(validateBoardSearch({ period: "28d", comparison: "previous_year", matchDayOfWeek: "true" })).toEqual({ period: "28d", comparison: "previous_year", matchDayOfWeek: true });
  });

  test("the saved range stays out of the address", () => {
    expect(boardSearchFor({ period: "7d", comparison: "previous_period" }, saved)).toEqual({});
    expect(boardSearchFor({ period: "7d" }, saved)).toEqual({ period: "7d" });
    expect(boardSearchFor({ period: "28d", from: "2026-01-01", to: "2026-01-02" }, saved)).toEqual({ period: "28d" });
    expect(boardSearchFor({ period: "custom", from: "2026-01-01", to: "2026-01-02" }, saved)).toEqual({ period: "custom", from: "2026-01-01", to: "2026-01-02" });
    expect(sameRange({ period: "7d", comparison: "previous_period" }, saved)).toBe(true);
    expect(sameRange({ period: "7d", comparison: "previous_period", matchDayOfWeek: true }, saved)).toBe(false);
  });

  test("only presets with relative comparisons can become a board's default", () => {
    expect(savableRange({ period: "24h", comparison: "previous_year", matchDayOfWeek: true })).toEqual({ period: "24h", comparison: "previous_year", matchDayOfWeek: true });
    expect(savableRange({ period: "realtime", comparison: "previous_period" })).toEqual({ period: "realtime" });
    expect(savableRange({ period: "custom", from: "2026-01-01", to: "2026-01-02" })).toBeNull();
    expect(savableRange({ period: "7d", comparison: "custom", compareFrom: "2026-01-01", compareTo: "2026-01-02" })).toBeNull();
    expect(savableRange({})).toBeNull();
  });
});

describe("board report queue", () => {
  test("at most the limit runs at once, in the order asked", async () => {
    const limit = createRequestLimiter(2);
    let running = 0, peak = 0;
    const started: number[] = [], finish: (() => void)[] = [];
    const task = (n: number) => limit(() => new Promise<number>((resolve) => {
      started.push(n); running++; peak = Math.max(peak, running);
      finish[n] = () => { running--; resolve(n); };
    }));
    const all = [0, 1, 2, 3, 4].map(task);
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await all[1];
    expect(started).toEqual([0, 1, 2]);
    finish[0]!(); finish[2]!();
    await Promise.all([all[0], all[2]]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    finish[3]!(); finish[4]!();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  test("a request cancelled while it waits never starts; failures free their slot", async () => {
    const limit = createRequestLimiter(1);
    let release!: () => void;
    const first = limit(() => new Promise<string>((resolve) => { release = () => resolve("first"); }));
    const controller = new AbortController();
    let started = false;
    const waiting = limit(async () => { started = true; return "second"; }, controller.signal);
    const third = limit(async () => "third");
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    release();
    expect(await first).toBe("first");
    expect(await third).toBe("third");
    expect(started).toBe(false);
    // Already cancelled before asking: refused without taking a slot.
    await expect(limit(async () => "never", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(limit(() => { throw new Error("sync failure"); })).rejects.toThrow("sync failure");
    await expect(limit(async () => { throw new Error("async failure"); })).rejects.toThrow("async failure");
    expect(await limit(async () => "still running")).toBe("still running");
  });
});

test("board addresses are tracked as templates, never with team or board identifiers", () => {
  expect(selfTrackingPath("/acme-corp/boards")).toBe("/:teamSlug/boards");
  expect(selfTrackingPath("/acme-corp/boards/")).toBe("/:teamSlug/boards");
  expect(selfTrackingPath("/acme-corp/boards/4a0c9c1e-6f7d-4f0b-9d5f-0a1b2c3d4e5f")).toBe("/:teamSlug/boards/:boardId");
  expect(selfTrackingPath("/acme-corp/boards/x/extra")).toBeNull();
  // Reserved roots never become a team slug.
  expect(selfTrackingPath("/api/boards")).toBeNull();
  expect(selfTrackingPath("/teams/boards/x")).toBeNull();
});

test("the refusals a board writer can run into have a localized message", () => {
  for (const text of [
    "Board not found", "This board changed. Reload before saving.",
    "Team editor access required to share a board", "Team editor access required to change a shared board", "Team editor access required to delete a shared board",
    `A team keeps at most ${boardLimits.teamBoards} shared boards; delete one first`,
    `You can keep at most ${boardLimits.personalBoards} personal boards in a team; delete one first`,
    "A widget refers to a site you cannot open in this team",
    "A team board cannot use a personal segment; share the segment with the site first",
    "A widget refers to a segment that no longer exists",
    "This board is too large; remove widgets, filters or notes",
    `A board holds at most ${boardLimits.widgets} widgets`,
    `Board names must be 1–${boardLimits.nameLength} characters`,
  ]) expect([text, localizeError(text) !== text]).toEqual([text, true]);
});
