import type { CrawlReport } from "@evumi/shared";

export type StatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "other";
export const statusClasses: readonly StatusClass[] = ["2xx", "3xx", "4xx", "5xx", "other"];

/** HTTP status codes grouped by class; 1xx and anything unexpected fall into "other". */
export function statusMix(statuses: CrawlReport["statuses"]): { statusClass: StatusClass; requests: number }[] {
  const totals = new Map<StatusClass, number>();
  for (const { status, requests } of statuses) {
    const statusClass: StatusClass = status >= 200 && status < 600 ? (`${Math.floor(status / 100)}xx` as StatusClass) : "other";
    totals.set(statusClass, (totals.get(statusClass) ?? 0) + requests);
  }
  return statusClasses.flatMap((statusClass) => (totals.has(statusClass) ? [{ statusClass, requests: totals.get(statusClass)! }] : []));
}

/** The busiest operators keep their own colour; every other operator is summed into one "other" stack. */
export function stackedSeries(report: Pick<CrawlReport, "series">, keep = 5) {
  const totals = new Map<string, number>();
  for (const row of report.series) totals.set(row.operator, (totals.get(row.operator) ?? 0) + row.requests);
  const operators = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, keep).map(([operator]) => operator);
  const buckets = new Map<string, Map<string | null, number>>();
  for (const row of report.series) {
    const key = operators.includes(row.operator) ? row.operator : null;
    const bucket = buckets.get(row.bucket) ?? new Map<string | null, number>();
    bucket.set(key, (bucket.get(key) ?? 0) + row.requests);
    buckets.set(row.bucket, bucket);
  }
  const hasOther = [...buckets.values()].some((bucket) => bucket.has(null));
  return {
    operators,
    hasOther,
    bars: [...buckets]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([bucket, parts]) => ({
        bucket,
        total: [...parts.values()].reduce((sum, value) => sum + value, 0),
        parts: [...operators, ...(hasOther ? [null] : [])].map((operator) => ({ operator, requests: parts.get(operator) ?? 0 })),
      })),
  };
}
