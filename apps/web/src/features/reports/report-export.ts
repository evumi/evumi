import { hasBreakdownSessionMetrics, type DimensionReport } from "@evumi/shared";

/** Export the visible page in server order, retaining exact numeric values. */
export function reportCsv(report: DimensionReport) {
  const sessionMetrics = hasBreakdownSessionMetrics(report.dimension);
  const cell = (value: unknown) => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [
    ["name", "visitors", "pageviews", "events", ...(sessionMetrics ? ["bounce_rate", "visit_duration_seconds"] : [])],
    ...report.rows.map(row => [row.name, row.visitors, row.pageviews, row.events,
      ...(sessionMetrics ? [row.bounceRate, row.visitDuration] : [])]),
  ].map(row => row.map(cell).join(",")).join("\r\n");
}
