import {
  boardBreakdownLimits, boardHeights, boardWidths,
  type BoardHeight, type BoardWidget, type BoardWidgetKind, type BoardWidth,
} from "@evumi/shared";

/**
 * Grid placement. Phones show one column; tablets use two tracks (narrow widgets pair up, wide
 * ones take the row); from 1024px a widget spans its own share of twelve columns. The classes
 * are spelled out so the stylesheet contains them.
 */
const widthClasses: Record<BoardWidth, string> = {
  3: "md:col-span-6 lg:col-span-3",
  4: "md:col-span-6 lg:col-span-4",
  6: "md:col-span-12 lg:col-span-6",
  8: "md:col-span-12 lg:col-span-8",
  12: "md:col-span-12",
};
/** A minimum on phones, where content sets the height; a fixed row height on the grid. */
const heightClasses: Record<BoardHeight, string> = {
  s: "min-h-48 md:h-48",
  m: "min-h-[27rem] md:h-[27rem]",
  l: "min-h-[36rem] md:h-[36rem]",
};
export const widthClass = (w: BoardWidth) => widthClasses[w];
export const heightClass = (h: BoardHeight) => heightClasses[h];

/** The size a new widget of each kind starts with. */
const defaultSizes: Record<BoardWidgetKind, { w: BoardWidth; h: BoardHeight }> = {
  metric: { w: 3, h: "s" },
  realtime: { w: 3, h: "s" },
  timeseries: { w: 8, h: "m" },
  breakdown: { w: 4, h: "m" },
  funnel: { w: 6, h: "l" },
  retention: { w: 12, h: "l" },
  note: { w: 4, h: "s" },
};
export const defaultSize = (kind: BoardWidgetKind) => defaultSizes[kind];

/** Plain-HTTP-safe random ID source: browsers omit crypto.randomUUID outside secure contexts. */
function randomWidgetId(): string {
  const source = globalThis.crypto;
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  if (typeof source?.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    source.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** IDs are generated in the browser; the server only checks their shape and uniqueness. */
export function newWidgetId(existing: readonly BoardWidget[], random: () => string = randomWidgetId): string {
  const taken = new Set(existing.map((widget) => widget.id));
  for (;;) {
    const id = random().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
    if (id && !taken.has(id)) return id;
  }
}

/** A widget of `kind` with that kind's defaults; site widgets start on `siteId`. */
export function newWidget(kind: BoardWidgetKind, id: string, siteId: string): BoardWidget {
  const base = { id, title: "", ...defaultSizes[kind] };
  if (kind === "note") return { ...base, kind, text: "" };
  const site = { ...base, siteId, filters: [] };
  switch (kind) {
    case "metric": return { ...site, kind, metric: "visitors" };
    case "timeseries": return { ...site, kind, metrics: ["visitors"] };
    case "breakdown": return { ...site, kind, dimension: "source", limit: boardBreakdownLimits.default };
    case "funnel": return { ...site, kind, funnelId: "" };
    default: return { ...site, kind };
  }
}

/** Moves the widget at `from` so it ends at `to`; out-of-range moves return the same array. */
export function moveWidget<T>(widgets: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= widgets.length || to >= widgets.length || !Number.isInteger(from) || !Number.isInteger(to))
    return widgets as T[];
  const next = [...widgets], [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * A drop on `targetId`: the dragged widget lands before it, or after it when the pointer is
 * past the target's middle. Dropping a widget on itself, or on a widget that is gone, changes nothing.
 */
export function dropWidget<T extends { id: string }>(widgets: readonly T[], draggedId: string, targetId: string, after: boolean): T[] {
  const from = widgets.findIndex((widget) => widget.id === draggedId);
  if (from < 0 || draggedId === targetId || !widgets.some((widget) => widget.id === targetId)) return widgets as T[];
  const next = [...widgets], [moved] = next.splice(from, 1);
  next.splice(next.findIndex((widget) => widget.id === targetId) + (after ? 1 : 0), 0, moved!);
  return next;
}

/** The next wider or narrower preset, stopping at the ends. */
export function stepWidth(w: BoardWidth, direction: 1 | -1): BoardWidth {
  return boardWidths[Math.min(boardWidths.length - 1, Math.max(0, boardWidths.indexOf(w) + direction))]!;
}
export function stepHeight(h: BoardHeight, direction: 1 | -1): BoardHeight {
  return boardHeights[Math.min(boardHeights.length - 1, Math.max(0, boardHeights.indexOf(h) + direction))]!;
}

/** Whether two definitions would store the same board; used to enable Save and warn before leaving. */
export function sameDefinition(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
