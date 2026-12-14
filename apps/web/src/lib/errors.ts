import type { DashboardFilter, ErrorIssue, ErrorOccurrence, ErrorOrigin, ErrorSort, Site } from "@evumi/shared";

/** Table header state to the server's order; the default lists the most frequent issue first. */
export function errorOrder(sorting: readonly { id: string; desc: boolean }[]): { sort: ErrorSort; direction: "asc" | "desc" } {
  const first = sorting[0];
  const sort: ErrorSort = first?.id === "visitors" ? "visitors" : first?.id === "lastSeen" ? "lastSeen" : first?.id === "firstSeen" ? "firstSeen" : "occurrences";
  return { sort, direction: first && !first.desc ? "asc" : "desc" };
}

/** Cache identity of the issue list. Site, dates, filters and list options are all part of it. */
export function errorsKey(site: Pick<Site, "id" | "teamId" | "timezone">, range: { start: number; end: number }, filters: readonly DashboardFilter[], options: Record<string, unknown>) {
  return ["errors", site.teamId, site.id, site.timezone, range.start, range.end, filters, options] as const;
}
export const errorIssueKey = (site: Pick<Site, "id" | "teamId" | "timezone">, range: { start: number; end: number }, filters: readonly DashboardFilter[], fingerprint: string) =>
  ["error-issue", site.teamId, site.id, site.timezone, range.start, range.end, filters, fingerprint] as const;

/** Goal and event filters select other events, so no error matches them; the view says so instead of suggesting the tracker is missing. */
export function filtersSelectOtherEvents(filters: readonly DashboardFilter[]): boolean {
  return filters.some((filter) => filter.dimension === "goal" || filter.dimension === "event");
}

/** Points of a polyline for a trend of equal slices in a width x height box; a flat trend sits on the baseline. */
export function sparklinePoints(trend: readonly number[], width: number, height: number): string {
  if (trend.length < 2) return "";
  const max = Math.max(1, ...trend), step = width / (trend.length - 1);
  return trend.map((value, i) => `${(i * step).toFixed(1)},${(height - 1 - (value / max) * (height - 2)).toFixed(1)}`).join(" ");
}

/** Start of slice `index` of a range cut into `buckets` equal slices, for labels and tooltips. */
export const bucketStart = (range: { start: number; end: number }, buckets: number, index: number) =>
  Math.round(range.start + ((range.end - range.start) * index) / buckets);

/** End of slice `index` of a range cut into `buckets` equal slices. */
export const bucketEnd = (range: { start: number; end: number }, buckets: number, index: number) =>
  Math.round(range.start + ((range.end - range.start) * (index + 1)) / buckets);

/** Message shown for an issue: the latest scrubbed message, else its type. */
export const issueTitle = (issue: { type: string; message: string }) => issue.message || issue.type;

export type IssueOrigin = Exclude<ErrorOrigin, "extension" | "opaque">;

/** Short Sentry-style issue code derived from the deterministic 16-hex fingerprint. */
export function shortFingerprint(fingerprint: string): string {
  return `#${fingerprint.slice(0, 8).toUpperCase()}`;
}

/** Uncaught browser/promise/app crashes vs explicitly caught exceptions. */
export function isUnhandledSource(source: string | undefined): boolean {
  return source === "window" || source === "promise" || source === "native";
}

export type ParsedFrame = {
  raw: string;
  fn: string;
  path: string;
  fileName: string;
  line: string;
  col: string;
};

/** Parses the stored tracker frame string ("function path:line:col") into structured parts. */
export function parseStoredFrame(raw: string): ParsedFrame {
  const trimmed = raw.trim();
  const space = trimmed.lastIndexOf(" ");
  const fnRaw = space > 0 ? trimmed.slice(0, space).trim() : "";
  const rest = space > 0 ? trimmed.slice(space + 1).trim() : trimmed;
  const loc = /^(.*?):(\d+):(\d+)$/.exec(rest) ?? /^(.*?):(\d+)$/.exec(rest);
  const path = loc ? loc[1]! : rest;
  const line = loc ? loc[2]! : "";
  const col = loc?.[3] ?? "";
  const segments = path.split("/").filter(Boolean);
  const fileName = segments.at(-1) || path || trimmed;
  return {
    raw: trimmed,
    fn: fnRaw === "?" ? "" : fnRaw,
    path,
    fileName,
    line,
    col,
  };
}

/** Compact relative timestamp (e.g. "2h ago" / "2小时前"), falling back to a short date for older timestamps. */
export function formatRelativeTime(at: number, now: number, locale: string, timezone: string): string {
  const diffSec = Math.round((at - now) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 45) {
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }).format(0, "second");
  }
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "short" });
  const absMinutes = Math.round(abs / 60);
  if (absMinutes < 60) return rtf.format(Math.round(diffSec / 60), "minute");
  const absHours = Math.round(abs / 3600);
  if (absHours < 24) return rtf.format(Math.round(diffSec / 3600), "hour");
  const absDays = Math.round(abs / 86400);
  if (absDays < 30) return rtf.format(Math.round(diffSec / 86400), "day");
  return new Date(at).toLocaleDateString(locale, { timeZone: timezone, month: "short", day: "numeric" });
}

/** Formats a histogram bucket timestamp for hover tooltips, keeping sub-day precision when buckets are shorter than a day. */
export function formatBucketTime(
  ts: number,
  range: { start: number; end: number },
  timezone: string,
  locale: string,
  buckets = 24,
): string {
  const spanMs = Math.max(0, range.end - range.start);
  if (spanMs <= 48 * 3_600_000) {
    return new Date(ts).toLocaleTimeString(locale, { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
  }
  if (spanMs / Math.max(1, buckets) < 86_400_000) {
    return new Date(ts).toLocaleString(locale, {
      timeZone: timezone,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  if (spanMs > 365 * 86_400_000) {
    return new Date(ts).toLocaleDateString(locale, { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" });
  }
  return new Date(ts).toLocaleDateString(locale, { timeZone: timezone, month: "numeric", day: "numeric" });
}

/** Concise X-axis tick label for error frequency charts. */
export function formatBucketAxisLabel(
  ts: number,
  range: { start: number; end: number },
  timezone: string,
  locale: string,
): string {
  const spanMs = Math.max(0, range.end - range.start);
  if (spanMs <= 48 * 3_600_000) {
    return new Date(ts).toLocaleTimeString(locale, { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
  }
  if (spanMs > 365 * 86_400_000) {
    return new Date(ts).toLocaleDateString(locale, { timeZone: timezone, year: "numeric", month: "numeric" });
  }
  return new Date(ts).toLocaleDateString(locale, { timeZone: timezone, month: "numeric", day: "numeric" });
}

/** Formats a readable JS stack trace document for syntax-highlighted viewing. */
export function formatStackDocument(
  issue: Pick<ErrorIssue, "type" | "message">,
  occurrence: Pick<ErrorOccurrence, "message"> | undefined,
  frames: readonly string[],
): string {
  const message = occurrence?.message || issue.message;
  const header = message ? `${issue.type}: ${message}` : issue.type;
  if (!frames.length) return `${header}\n// No stack frames reported`;
  const lines = frames.map((raw) => {
    const f = parseStoredFrame(raw);
    const loc = f.line ? `${f.path}:${f.line}${f.col ? `:${f.col}` : ""}` : f.path;
    return f.fn ? `    at ${f.fn} (${loc})` : `    at ${loc}`;
  });
  return `${[header, ...lines].join("\n")}\n`;
}

/** Formats a deterministic JSON snapshot of one error occurrence for viewing and diffing. */
export function formatOccurrencePayload(
  issue: Pick<ErrorIssue, "fingerprint" | "type" | "message" | "origin" | "release">,
  occurrence: ErrorOccurrence | undefined,
  frames: readonly string[],
  timezone: string,
): string {
  const parsedFrames = frames.map((raw) => {
    const f = parseStoredFrame(raw);
    return {
      function: f.fn || "<anonymous>",
      file: f.path,
      ...(f.line ? { line: Number(f.line) } : {}),
      ...(f.col ? { column: Number(f.col) } : {}),
    };
  });
  const payload = {
    fingerprint: issue.fingerprint,
    type: issue.type,
    message: occurrence?.message || issue.message || "",
    origin: issue.origin,
    mechanism: occurrence?.source || "unknown",
    handled: !isUnhandledSource(occurrence?.source),
    release: occurrence?.release || issue.release || null,
    timestamp: occurrence ? new Date(occurrence.at).toISOString() : null,
    timezone,
    context: {
      page: occurrence?.pathname || null,
      browser: occurrence?.browser || null,
      os: occurrence?.os || null,
      device: occurrence?.device || null,
      sessionId: occurrence?.sessionId || null,
    },
    stackFrames: parsedFrames,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
