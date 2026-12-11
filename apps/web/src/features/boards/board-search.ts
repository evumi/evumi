import type { BoardRange } from "@evumi/shared";
import { periods, validDate, type DateSelection, type Period } from "../../lib/report-range";

/** The board page's URL state: a date selection. Without a period the board's own default applies. */
export type BoardSearch = DateSelection;

export function validateBoardSearch(s: Record<string, unknown>): BoardSearch {
  const text = (key: string) => (typeof s[key] === "string" ? (s[key] as string) : undefined);
  let period = periods.some((p) => p.id === s.period) ? (s.period as Period) : undefined;
  let from = text("from"), to = text("to");
  if (period === "custom" && (!validDate(from) || !validDate(to) || from > to)) period = undefined;
  if (period !== "custom") from = to = undefined;
  let comparison = ["previous_period", "previous_year", "custom"].includes(String(s.comparison)) ? (s.comparison as DateSelection["comparison"]) : undefined;
  let compareFrom = text("compareFrom"), compareTo = text("compareTo");
  if (comparison === "custom" && (!validDate(compareFrom) || !validDate(compareTo) || compareFrom > compareTo)) comparison = undefined;
  if (comparison !== "custom") compareFrom = compareTo = undefined;
  // A comparison in the URL belongs to the period next to it, never to the board's stored default.
  if (!period || period === "realtime") comparison = compareFrom = compareTo = undefined;
  const matchDayOfWeek = (comparison === "previous_period" || comparison === "previous_year") && (s.matchDayOfWeek === true || s.matchDayOfWeek === "true") ? true : undefined;
  return compact({ period, from, to, comparison, compareFrom, compareTo, matchDayOfWeek });
}

const compact = (selection: DateSelection): DateSelection =>
  Object.fromEntries(Object.entries(selection).filter(([, value]) => value !== undefined)) as DateSelection;

/** What the page shows: the range in the URL, otherwise the range saved with the board. */
export function boardSelection(search: BoardSearch, saved: BoardRange): DateSelection {
  return search.period ? search : { ...saved };
}

/** The URL for a selection: nothing when it is the board's saved default, so shared links stay short. */
export function boardSearchFor(selection: DateSelection, saved: BoardRange): BoardSearch {
  const next = compact({ ...selection, comparison: selection.period === "realtime" ? undefined : selection.comparison });
  if (next.comparison !== "custom") { delete next.compareFrom; delete next.compareTo; }
  if (!next.comparison || next.comparison === "custom") delete next.matchDayOfWeek;
  if (next.period !== "custom") { delete next.from; delete next.to; }
  return sameRange(next, saved) ? {} : next;
}

/** A selection that a board can keep as its default: any preset, with a relative comparison. */
export function savableRange(selection: DateSelection): BoardRange | null {
  if (!selection.period || selection.period === "custom" || selection.comparison === "custom") return null;
  const comparison = selection.period === "realtime" ? undefined : selection.comparison;
  return { period: selection.period, ...(comparison ? { comparison } : {}), ...(comparison && selection.matchDayOfWeek ? { matchDayOfWeek: true } : {}) };
}

export function sameRange(selection: DateSelection, saved: BoardRange): boolean {
  const range = savableRange(selection);
  return !!range && range.period === saved.period && range.comparison === saved.comparison && !!range.matchDayOfWeek === !!saved.matchDayOfWeek;
}
